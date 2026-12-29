import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { b32Encode, b32Decode, hotp, verifyTotp, makeRecoveryCodes, matchRecovery } from "./core.mjs";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { handleTenantRequest } from "./tenant.mjs";

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID;
if (!PROJECT_ID) throw new Error("FIREBASE_PROJECT_ID is required.");
function firebaseCredential() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is required; Application Default Credentials are disabled.");
  let serviceAccount;
  try { serviceAccount = JSON.parse(raw); }
  catch { throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must contain valid JSON."); }
  if (serviceAccount.project_id !== PROJECT_ID || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error("Firebase Admin credential project or required fields do not match.");
  }
  return cert(serviceAccount);
}
const existingApps = getApps();
if (existingApps.length > 0 && existingApps[0].options.projectId !== PROJECT_ID) {
  throw new Error("Existing Firebase Admin app is configured for a different project.");
}
const app = existingApps[0] ?? initializeApp({
  credential: firebaseCredential(),
  projectId: PROJECT_ID,
});
const auth = getAuth(app);
const db = getFirestore(app);
const PORT = Number(process.env.PORT || 10000);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "https://akt-firebase-pos-staging.web.app";
const PUBLIC = "ownerSecurity";
const PRIVATE = "ownerSecurityPrivate";
const AUTHZ = "platformAdminAuthorizations";
const SESSION_TTL_MS = 15 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const LOCK_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const OWNER_RATE_WINDOW_MS = 60 * 1000;
const OWNER_RATE_LIMIT = 20;
const MAX_RATE_LIMIT_KEYS = 1000;
const ownerRequestWindows = new Map();
function enforceOwnerRateLimit(uid, now = Date.now()) {
  if (ownerRequestWindows.size > MAX_RATE_LIMIT_KEYS) {
    for (const [key, value] of ownerRequestWindows) {
      if (now - value.startedAt >= OWNER_RATE_WINDOW_MS) ownerRequestWindows.delete(key);
    }
    while (ownerRequestWindows.size > MAX_RATE_LIMIT_KEYS) ownerRequestWindows.delete(ownerRequestWindows.keys().next().value);
  }
  const current = ownerRequestWindows.get(uid);
  if (!current || now - current.startedAt >= OWNER_RATE_WINDOW_MS) {
    ownerRequestWindows.set(uid, { startedAt: now, count: 1 });
    return;
  }
  current.count += 1;
  if (current.count > OWNER_RATE_LIMIT) throw new ApiError(429, "Too many Owner security requests. Wait one minute and retry.");
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}
function json(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024) throw new ApiError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ApiError(400, "Request body must be valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }
  return parsed;
}

function validateCode(value){
  if(typeof value!=="string" || value.length>64 || value.trim().length<6) throw new ApiError(400,"Enter a valid authenticator or recovery code.");
  return value.trim();
}
function sessionsWith(current,authTime,expires,now){
  const active=Object.entries(current??{}).filter(([k,v])=>/^\d+$/.test(k)&&Number.isFinite(v)&&v>now)
    .sort((a,b)=>Number(a[0])-Number(b[0])).slice(-9);
  const out={}; for(const [k,v] of active) out[k]=v;
  out[String(authTime)]=expires; return out;
}
async function authenticate(req){
  const header=req.headers.authorization||"";
  if(!header.startsWith("Bearer ")) throw new ApiError(401,"Firebase ID token required.");
  let decoded;
  try { decoded=await auth.verifyIdToken(header.slice(7),true); }
  catch (error) {
    const code = error && typeof error.code === "string" ? error.code : "unknown";
    const name = error && typeof error.name === "string" ? error.name : "Error";
    console.error(JSON.stringify({event:"firebase_id_token_verification_failed",scope:"platform_owner",code,name}));
    throw new ApiError(401,"Firebase ID token is invalid or revoked.");
  }
  if(decoded.email_verified!==true) throw new ApiError(403,"A verified Google account is required.");
  if(!Number.isSafeInteger(decoded.auth_time) || decoded.auth_time<=0) throw new ApiError(401,"Authenticated session is missing auth_time.");
  const uid=decoded.uid;
  const [authzSnap, publicSnap]=await Promise.all([
    db.collection(AUTHZ).doc(uid).get(),
    db.collection(PUBLIC).doc(uid).get(),
  ]);
  const authz=authzSnap.data()||{};
  if(!authzSnap.exists || authz.ownerUid!==uid || authz.role!=="platform_owner" || authz.active!==true){
    throw new ApiError(403,"Platform Owner authorization is not active.");
  }
  return {uid,authTime:decoded.auth_time,email:decoded.email||"",publicRef:db.collection(PUBLIC).doc(uid),privateRef:db.collection(PRIVATE).doc(uid),publicSnap};
}
async function route(req,res){
  const requestUrl = new URL(req.url || "/", "http://localhost");
  if(req.method==="GET" && requestUrl.pathname==="/healthz") return json(res,200,{ok:true,service:"owner-2fa"});
  if (requestUrl.pathname.startsWith("/v1/tenant/")) return handleTenantRequest({ req, res, auth, db, readBody, json });
  const user=await authenticate(req);
  enforceOwnerRateLimit(user.uid);
  const ownerAuditId=createHash("sha256").update(user.uid).digest("hex").slice(0,16);
  console.info(JSON.stringify({event:"owner_2fa_request",ownerAuditId,method:req.method,path:requestUrl.pathname,at:new Date().toISOString()}));
  const body=req.method==="POST"?await readBody(req):{};
  const now=Date.now();
  const pub=user.publicRef, priv=user.privateRef;
  if(req.method==="GET" && requestUrl.pathname==="/v1/owner/status"){
    const d=user.publicSnap.data()||{};
    const expires=Number(d.verifiedSessions?.[String(user.authTime)]||0);
    return json(res,200,{enabled:d.totpEnabled===true,verified:d.totpEnabled===true&&expires>now,expiresAtMs:expires,recoveryCodesRemaining:Number(d.recoveryCodesRemaining||0)});
  }
  if(req.method==="POST" && requestUrl.pathname==="/v1/owner/migrate"){
    const result=await db.runTransaction(async tx=>{
      const [ps,ss]=await Promise.all([tx.get(pub),tx.get(priv)]);
      if(!ps.exists) return {migrated:false};
      const p=ps.data()||{}, s=ss.data()||{};
      if(p.ownerUid!==user.uid || (ss.exists&&s.ownerUid!==user.uid)) throw new ApiError(403,"Owner security identity mismatch.");
      const hasSecret=typeof p.totpSecret==="string"&&p.totpSecret.length>0;
      const hasRecovery=Array.isArray(p.recoveryCodeHashes);
      if(!hasSecret&&!hasRecovery) return {migrated:false};
      if(p.totpEnabled!==true) throw new ApiError(409,"Legacy security data is disabled; manual review is required.");
      const secret=typeof s.totpSecret==="string"&&s.totpSecret.length>0?s.totpSecret:p.totpSecret;
      const entries=Array.isArray(s.recoveryCodeHashes)?s.recoveryCodeHashes:(Array.isArray(p.recoveryCodeHashes)?p.recoveryCodeHashes:[]);
      const validSecret=typeof secret==="string"&&secret.length>=16&&secret.length<=128&&b32Decode(secret).length>=16;
      const validEntries=entries.length<=16&&entries.every(e=>e&&typeof e==="object"&&typeof e.salt==="string"&&/^(?:[a-f0-9]{24}|[a-f0-9]{32})$/i.test(e.salt)&&typeof e.hash==="string"&&/^[a-f0-9]{64}$/i.test(e.hash)&&typeof e.used==="boolean"&&(e.algorithm===undefined||["sha256-v1","scrypt-v1"].includes(e.algorithm)));
      if(!validSecret||!validEntries) throw new ApiError(409,"Legacy Owner 2FA data is incomplete; no data was changed.");
      const normalized=entries.map(e=>({...e,algorithm:e.algorithm??(e.salt.length===24?"sha256-v1":"scrypt-v1")}));
      tx.set(priv,{ownerUid:user.uid,totpSecret:secret,recoveryCodeHashes:normalized,lastTotpStep:Number(s.lastTotpStep??-1),updatedAt:FieldValue.serverTimestamp()},{merge:true});
      tx.update(pub,{totpSecret:FieldValue.delete(),recoveryCodeHashes:FieldValue.delete(),recoveryCodesRemaining:normalized.filter(e=>e.used===false).length,updatedAt:FieldValue.serverTimestamp()});
      return {migrated:true};
    });
    return json(res,200,result);
  }
  if(req.method==="POST" && requestUrl.pathname==="/v1/owner/enrollment/start"){
    const p=await pub.get();
    if(p.exists&&p.get("totpEnabled")===true) throw new ApiError(409,"Owner 2FA is already enabled.");
    const secret=b32Encode(randomBytes(20)), generated=makeRecoveryCodes(), expiry=now+PENDING_TTL_MS;
    await db.runTransaction(async tx=>{
      const latest=await tx.get(pub);
      if(latest.exists&&latest.get("totpEnabled")===true) throw new ApiError(409,"Owner 2FA is already enabled.");
      tx.set(priv,{ownerUid:user.uid,pendingTotpSecret:secret,pendingRecoveryCodeHashes:generated.entries,pendingExpiresAtMs:expiry,pendingFailedAttempts:0,pendingLockUntilMs:0,updatedAt:FieldValue.serverTimestamp()},{merge:true});
    });
    return json(res,200,{totpSecret:secret,recoveryCodes:generated.codes,expiresAtMs:expiry});
  }
  if(req.method==="POST" && requestUrl.pathname==="/v1/owner/enrollment/confirm"){
    const code=validateCode(body.code);
    const result=await db.runTransaction(async tx=>{
      const [ps,ss]=await Promise.all([tx.get(pub),tx.get(priv)]);
      const s=ss.data()||{};
      if(!ss.exists||typeof s.pendingTotpSecret!=="string"||!Array.isArray(s.pendingRecoveryCodeHashes)||Number(s.pendingExpiresAtMs||0)<=now) throw new ApiError(409,"2FA enrollment expired; start again.");
      if(Number(s.pendingLockUntilMs||0)>now) return {verified:false,failedAttempts:Number(s.pendingFailedAttempts||0),lockUntilMs:Number(s.pendingLockUntilMs||0)};
      const step=verifyTotp(s.pendingTotpSecret,code,now);
      if(step===null){
        const attempts=Math.min(100,Number(s.pendingFailedAttempts||0)+1), lock=attempts>=MAX_ATTEMPTS&&attempts%MAX_ATTEMPTS===0?now+LOCK_MS:0;
        tx.set(priv,{pendingFailedAttempts:attempts,pendingLockUntilMs:lock,updatedAt:FieldValue.serverTimestamp()},{merge:true});
        return {verified:false,failedAttempts:attempts,lockUntilMs:lock};
      }
      const p=ps.data()||{}, expiry=now+SESSION_TTL_MS;
      tx.set(pub,{ownerUid:user.uid,email:user.email.toLowerCase().slice(0,120),totpEnabled:true,recoveryCodesRemaining:8,failedAttempts:0,lockUntilMs:0,verifiedSessions:sessionsWith(p.verifiedSessions,user.authTime,expiry,now),createdAt:p.createdAt??FieldValue.serverTimestamp(),updatedAt:FieldValue.serverTimestamp()});
      tx.set(priv,{ownerUid:user.uid,totpSecret:s.pendingTotpSecret,recoveryCodeHashes:s.pendingRecoveryCodeHashes,lastTotpStep:step,pendingTotpSecret:FieldValue.delete(),pendingRecoveryCodeHashes:FieldValue.delete(),pendingExpiresAtMs:FieldValue.delete(),pendingFailedAttempts:FieldValue.delete(),pendingLockUntilMs:FieldValue.delete(),updatedAt:FieldValue.serverTimestamp()},{merge:true});
      return {verified:true,failedAttempts:0,lockUntilMs:0,expiresAtMs:expiry};
    });
    return json(res,200,result);
  }
  if(req.method==="POST" && requestUrl.pathname==="/v1/owner/verify"){
    const code=validateCode(body.code), method=body.method==="recovery"?"recovery":"totp";
    const result=await db.runTransaction(async tx=>{
      const [ps,ss]=await Promise.all([tx.get(pub),tx.get(priv)]);
      const p=ps.data()||{}, s=ss.data()||{};
      if(!ps.exists||p.totpEnabled!==true||!ss.exists||typeof s.totpSecret!=="string") throw new ApiError(409,"Owner 2FA is not configured.");
      if(Number(p.lockUntilMs||0)>now) return {verified:false,failedAttempts:Number(p.failedAttempts||0),lockUntilMs:Number(p.lockUntilMs||0)};
      let valid=false, step=null, index=-1;
      if(method==="recovery"){index=matchRecovery(code,s.recoveryCodeHashes||[]);valid=index>=0;}
      else {step=verifyTotp(s.totpSecret,code,now);valid=step!==null&&step>Number(s.lastTotpStep??-1);}
      if(!valid){
        const attempts=Math.min(100,Number(p.failedAttempts||0)+1), lock=attempts>=MAX_ATTEMPTS&&attempts%MAX_ATTEMPTS===0?now+LOCK_MS:0;
        tx.update(pub,{failedAttempts:attempts,lockUntilMs:lock,updatedAt:FieldValue.serverTimestamp()});
        return {verified:false,failedAttempts:attempts,lockUntilMs:lock};
      }
      const expiry=now+SESSION_TTL_MS, verifiedSessions=sessionsWith(p.verifiedSessions,user.authTime,expiry,now);
      if(method==="recovery"){
        const entries=[...(s.recoveryCodeHashes||[])]; entries[index]={...entries[index],used:true};
        tx.update(pub,{failedAttempts:0,lockUntilMs:0,recoveryCodesRemaining:entries.filter(e=>e.used===false).length,verifiedSessions,updatedAt:FieldValue.serverTimestamp()});
        tx.update(priv,{recoveryCodeHashes:entries,updatedAt:FieldValue.serverTimestamp()});
      } else {
        tx.update(pub,{failedAttempts:0,lockUntilMs:0,verifiedSessions,updatedAt:FieldValue.serverTimestamp()});
        tx.update(priv,{lastTotpStep:step,updatedAt:FieldValue.serverTimestamp()});
      }
      return {verified:true,failedAttempts:0,lockUntilMs:0,expiresAtMs:expiry};
    });
    return json(res,200,result);
  }
  if(req.method==="POST" && requestUrl.pathname==="/v1/owner/rekey/start"){
    const code=validateCode(body.currentCode);
    const result=await db.runTransaction(async tx=>{
      const [ps,ss]=await Promise.all([tx.get(pub),tx.get(priv)]);
      const p=ps.data()||{}, s=ss.data()||{};
      if(!ps.exists||p.totpEnabled!==true||!ss.exists||typeof s.totpSecret!=="string") throw new ApiError(409,"Owner 2FA is not configured.");
      if(Number(p.lockUntilMs||0)>now) return {started:false,failedAttempts:Number(p.failedAttempts||0),lockUntilMs:Number(p.lockUntilMs||0)};
      const step=verifyTotp(s.totpSecret,code,now);
      if(step===null||step<=Number(s.lastTotpStep??-1)){
        const attempts=Math.min(100,Number(p.failedAttempts||0)+1),lock=attempts>=MAX_ATTEMPTS&&attempts%MAX_ATTEMPTS===0?now+LOCK_MS:0;
        tx.update(pub,{failedAttempts:attempts,lockUntilMs:lock,updatedAt:FieldValue.serverTimestamp()});
        return {started:false,failedAttempts:attempts,lockUntilMs:lock};
      }
      const secret=b32Encode(randomBytes(20)), generated=makeRecoveryCodes(), expiry=now+PENDING_TTL_MS;
      tx.set(priv,{pendingTotpSecret:secret,pendingRecoveryCodeHashes:generated.entries,pendingExpiresAtMs:expiry,pendingFailedAttempts:0,pendingLockUntilMs:0,lastTotpStep:step,updatedAt:FieldValue.serverTimestamp()},{merge:true});
      tx.update(pub,{failedAttempts:0,lockUntilMs:0,updatedAt:FieldValue.serverTimestamp()});
      return {started:true,totpSecret:secret,recoveryCodes:generated.codes,expiresAtMs:expiry,failedAttempts:0,lockUntilMs:0};
    });
    return json(res,200,result);
  }
  if(req.method==="POST" && requestUrl.pathname==="/v1/owner/disable"){
    const code=validateCode(body.code), method=body.method==="recovery"?"recovery":"totp";
    const disabled=await db.runTransaction(async tx=>{
      const [ps,ss]=await Promise.all([tx.get(pub),tx.get(priv)]);
      const p=ps.data()||{}, s=ss.data()||{};
      if(!ps.exists||p.totpEnabled!==true||!ss.exists||typeof s.totpSecret!=="string") throw new ApiError(409,"Owner 2FA is not configured.");
      if(Number(p.lockUntilMs||0)>now) return false;
      let valid=false,step=null,index=-1;
      if(method==="recovery"){index=matchRecovery(code,s.recoveryCodeHashes||[]);valid=index>=0;}
      else {step=verifyTotp(s.totpSecret,code,now);valid=step!==null&&step>Number(s.lastTotpStep??-1);}
      if(!valid){
        const attempts=Math.min(100,Number(p.failedAttempts||0)+1),lock=attempts>=MAX_ATTEMPTS&&attempts%MAX_ATTEMPTS===0?now+LOCK_MS:0;
        tx.update(pub,{failedAttempts:attempts,lockUntilMs:lock,updatedAt:FieldValue.serverTimestamp()}); return false;
      }
      tx.update(pub,{totpEnabled:false,recoveryCodesRemaining:0,failedAttempts:0,lockUntilMs:0,verifiedSessions:{},updatedAt:FieldValue.serverTimestamp()});
      tx.delete(priv); return true;
    });
    return json(res,200,{disabled});
  }
  if(req.method==="POST" && requestUrl.pathname==="/v1/owner/recovery/regenerate"){
    const code=validateCode(body.code);
    const generated=makeRecoveryCodes();
    const result=await db.runTransaction(async tx=>{
      const [ps,ss]=await Promise.all([tx.get(pub),tx.get(priv)]);
      const p=ps.data()||{},s=ss.data()||{};
      if(!ps.exists||p.totpEnabled!==true||!ss.exists||typeof s.totpSecret!=="string") throw new ApiError(409,"Owner 2FA is not configured.");
      if(Number(p.lockUntilMs||0)>now) return {regenerated:false,failedAttempts:Number(p.failedAttempts||0),lockUntilMs:Number(p.lockUntilMs||0)};
      const step=verifyTotp(s.totpSecret,code,now);
      if(step===null||step<=Number(s.lastTotpStep??-1)){
        const attempts=Math.min(100,Number(p.failedAttempts||0)+1),lock=attempts>=MAX_ATTEMPTS&&attempts%MAX_ATTEMPTS===0?now+LOCK_MS:0;
        tx.update(pub,{failedAttempts:attempts,lockUntilMs:lock,updatedAt:FieldValue.serverTimestamp()});
        return {regenerated:false,failedAttempts:attempts,lockUntilMs:lock};
      }
      tx.update(pub,{failedAttempts:0,lockUntilMs:0,recoveryCodesRemaining:8,updatedAt:FieldValue.serverTimestamp()});
      tx.update(priv,{recoveryCodeHashes:generated.entries,lastTotpStep:step,updatedAt:FieldValue.serverTimestamp()});
      return {regenerated:true,failedAttempts:0,lockUntilMs:0};
    });
    return json(res,200,result.regenerated?{...result,recoveryCodes:generated.codes}:result);
  }
  throw new ApiError(404,"Route not found.");
}
const server=createServer(async(req,res)=>{
  const origin=req.headers.origin;
  if (origin && origin === ALLOWED_ORIGIN) {
    res.setHeader("access-control-allow-origin", ALLOWED_ORIGIN);
    res.setHeader("vary", "Origin");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  }
  if (req.method === "OPTIONS") {
    if (origin !== ALLOWED_ORIGIN) return json(res,403,{error:"Origin not allowed."});
    res.writeHead(204); return res.end();
  }
  try { await route(req,res); }
  catch(err){
    const status=err instanceof ApiError || Number.isInteger(err?.status) ? err.status : 500;
    if(status===500) console.error("2FA API internal error:",err?.message||"unknown");
    json(res,status,{error:status===500?"Internal security service error.":err.message});
  }
});
server.listen(PORT,"0.0.0.0",()=>console.log(`Owner 2FA API listening on ${PORT}`));
