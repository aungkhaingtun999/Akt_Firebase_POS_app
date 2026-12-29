import { randomBytes, createHash, createHmac, timingSafeEqual, scryptSync } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function b32Encode(input) {
  let bits=0, value=0, out="";
  for (const byte of input) {
    value=(value<<8)|byte; bits+=8;
    while(bits>=5){ out+=BASE32[(value >>> (bits-5))&31]; bits-=5; }
  }
  if(bits>0) out+=BASE32[(value<<(5-bits))&31];
  return out;
}
export function b32Decode(input) {
  let bits=0, value=0; const out=[];
  for(const char of input.toUpperCase().replace(/[^A-Z2-7]/g,"")){
    const idx=BASE32.indexOf(char); if(idx<0) continue;
    value=(value<<5)|idx; bits+=5;
    if(bits>=8){ out.push((value >>> (bits-8))&255); bits-=8; }
  }
  return Buffer.from(out);
}
export function hotp(secret,counter) {
  const key=b32Decode(secret);
  if(key.length<16) throw new Error("Invalid authenticator secret.");
  const msg=Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const digest=createHmac("sha1",key).update(msg).digest();
  const off=digest[digest.length-1]&15;
  const n=((digest[off]&127)<<24)|((digest[off+1]&255)<<16)|((digest[off+2]&255)<<8)|(digest[off+3]&255);
  return String(n%1000000).padStart(6,"0");
}
export function verifyTotp(secret,token,now=Date.now()) {
  const clean=String(token).replace(/\\s+/g,"");
  if(!/^\\d{6}$/.test(clean)) return null;
  const supplied=Buffer.from(clean), current=Math.floor(now/30000);
  for(let offset=-2;offset<=2;offset++){
    const step=current+offset; if(step<0) continue;
    const expected=Buffer.from(hotp(secret,step));
    if(supplied.length===expected.length&&timingSafeEqual(supplied,expected)) return step;
  }
  return null;
}
export function normalizeCode(code){ return String(code).toUpperCase().replace(/[^A-Z0-9]/g,""); }
export function hashRecovery(code,salt,algorithm="scrypt-v1"){
  const normalized=normalizeCode(code);
  return algorithm==="sha256-v1"
    ? createHash("sha256").update(`${salt}:${normalized}`).digest()
    : scryptSync(normalized,Buffer.from(salt,"hex"),32);
}
export function makeRecoveryCodes(){
  const codes=[], entries=[];
  for(let i=0;i<8;i++){
    const code=b32Encode(randomBytes(10)).match(/.{1,4}/g).join("-");
    const salt=randomBytes(16).toString("hex");
    entries.push({salt,hash:hashRecovery(code,salt).toString("hex"),used:false,algorithm:"scrypt-v1"});
    codes.push(code);
  }
  return {codes,entries};
}
export function matchRecovery(code,entries=[]){
  if(normalizeCode(code).length<8) return -1;
  let found=-1;
  for(let i=0;i<entries.length;i++){
    const e=entries[i]; if(!e||e.used!==false) continue;
    const alg=e.algorithm??(e.salt?.length===24?"sha256-v1":"scrypt-v1");
    if(!["sha256-v1","scrypt-v1"].includes(alg)||!/^(?:[a-f0-9]{24}|[a-f0-9]{32})$/i.test(e.salt||"")||!/^[a-f0-9]{64}$/i.test(e.hash||"")) continue;
    const candidate=hashRecovery(code,e.salt,alg), expected=Buffer.from(e.hash,"hex");
    if(candidate.length===expected.length&&timingSafeEqual(candidate,expected)&&found<0) found=i;
  }
  return found;
}
