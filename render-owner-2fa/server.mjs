import { createServer } from "node:http";
import { randomBytes, createHash, createHmac, timingSafeEqual, scryptSync } from "node:crypto";
import { cert, getApps, initializeApp, applicationDefault } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID;
if (!PROJECT_ID) throw new Error("FIREBASE_PROJECT_ID is required.");
function firebaseCredential() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) return applicationDefault();
  let serviceAccount;
  try { serviceAccount = JSON.parse(raw); }
  catch { throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must contain valid JSON."); }
  if (serviceAccount.project_id !== PROJECT_ID || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error("Firebase Admin credential project or required fields do not match.");
  }
  return cert(serviceAccount);
}
const app = getApps()[0] ?? initializeApp({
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
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 8192) throw new ApiError(413, "Request body too large.");
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new ApiError(400, "Invalid JSON body."); }
}
function b32Encode(input) {
  let bits=0, value=0, out="";
  for (const byte of input) {
    value=(value<<8)|byte; bits+=8;
    while(bits>=5){ out+=BASE32[(value >>> (bits-5))&31]; bits-=5; }
  }
  if(bits>0) out+=BASE32[(value<<(5-bits))&31];
  return out;
}
function b32Decode(input) {
  let bits=0, value=0; const out=[];
  for(const char of input.toUpperCase().replace(/[^A-Z2-7]/g,"")){
    const idx=BASE32.indexOf(char); if(idx<0) continue;
    value=(value<<5)|idx; bits+=5;
    if(bits>=8){ out.push((value >>> (bits-8))&255); bits-=8; }
  }
  return Buffer.from(out);
}
function hotp(secret,counter) {
  const key=b32Decode(secret);
  if(key.length<16) throw new ApiError(409,"Stored authenticator secret is invalid.");
  const msg=Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const digest=createHmac("sha1",key).update(msg).digest();
  const off=digest[digest.length-1]&15;
  const n=((digest[off]&127)<<24)|((digest[off+1]&255)<<16)|((digest[off+2]&255)<<8)|(digest[off+3]&255);
  return String(n%1000000).padStart(6,"0");
}
function verifyTotp(secret, token, now=Date.now()) {
  const clean=String(token).replace(/\s+/g,"");
  if(!/^\d{6}$/.test(clean)) return null;
  const supplied=Buffer.from(clean), current=Math.floor(now/30000);
  for(let offset=-2;offset<=2;offset++){
    const step=current+offset; if(step<0) continue;
    const expected=Buffer.from(hotp(secret,step));
    if(supplied.length===expected.length && timingSafeEqual(supplied,expected)) return step;
  }
  return null;
}
function normalizeCode(code){ return String(code).toUpperCase().replace(/[^A-Z0-9]/g,""); }
function hashRecovery(code,salt,algorithm="scrypt-v1"){
  const normalized=normalizeCode(code);
  return algorithm==="sha256-v1"
    ? createHash("sha256").update(`${salt}:${normalized}`).digest()
    : scryptSync(normalized,Buffer.from(salt,"hex"),32);
}
function makeRecoveryCodes(){
  const codes=[], entries=[];
  for(let i=0;i<8;i++){
    const code=b32Encode(randomBytes(10)).match(/.{1,4}/g).join("-");
    const salt=randomBytes(16).toString("hex");
    entries.push({salt,hash:hashRecovery(code,salt).toString("hex"),used:false,algorithm:"scrypt-v1"});
    codes.push(code);
  }
  return {codes,entries};
}
function matchRecovery(code,entries=[]){
  if(normalizeCode(code).length<8) return -1;
  let found=-1;
  for(let i=0;i<entries.length;i++){
    const e=entries[i]; if(!e || e.used!==false) continue;
    const alg=e.algorithm ?? (e.salt?.length===24?"sha256-v1":"scrypt-v1");
    if(!/^(?:[a-f0-9]{24}|[a-f0-9]{32})$/i.test(e.salt||"") || !/^[a-f0-9]{64}$/i.test(e.hash||"")) continue;
    const candidate=hashRecovery(code,e.salt,alg), expected=Buffer.from(e.hash,"hex");
    if(candidate.length===expected.length && timingSafeEqual(candidate,expected) && found<0) found=i;
  }
  return found;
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
  catch { throw new ApiError(401,"Firebase ID token is invalid or revoked."); }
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
  if(req.method==="GET" && req.url==="/healthz") return json(res,200,{ok:true,service:"owner-2fa"});
  const user=await authenticate(req);
  const body=req.method==="POST"?await readBody(req):{};
  const now=Date.now();
  const pub=user.publicRef, priv=user.privateRef;
  if(req.method==="GET" && req.url==="/v1/owner/status"){
    const d=user.publicSnap.data()||{};
    const expires=Number(d.verifiedSessions?.[String(user.authTime)]||0);
    return json(res,200,{enabled:d.totpEnabled===true,verified:d.totpEnabled===true&&expires>now,expiresAtMs:expires,recoveryCodesRemaining:Number(d.recoveryCodesRemaining||0)});
  }
  if(req.method==="POST" && req.url==="/v1/owner/migrate"){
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
  if(req.method==="POST" && req.url==="/v1/owner/enrollment/start"){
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
  if(req.method==="POST" && req.url==="/v1/owner/enrollment/confirm"){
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
  if(req.method==="POST" && req.url==="/v1/owner/verify"){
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
  if(req.method==="POST" && req.url==="/v1/owner/rekey/start"){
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
  if(req.method==="POST" && req.url==="/v1/owner/disable"){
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
  if(req.method==="POST" && req.url==="/v1/owner/recovery/regenerate"){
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
    const status=err instanceof ApiError?err.status:500;
    if(status===500) console.error("Owner 2FA API internal error:",err?.message||"unknown");
    json(res,status,{error:status===500?"Internal security service error.":err.message});
  }
});
server.listen(PORT,"0.0.0.0",()=>console.log(`Owner 2FA API listening on ${PORT}`));
