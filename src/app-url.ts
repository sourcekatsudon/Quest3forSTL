export const APP_URL='https://qstl.vercel.app/';
export const IOS_AR_MODE_PARAM='ar';
export const IOS_AR_MODEL_PARAM='model';

export interface IosArUrlTarget{
 requested:boolean;
 modelId:string|null;
 invalidReason:'missing-id'|'invalid-id'|null;
}

export function getShareURL(current:string):string{
 const url=new URL(current);
 if(url.hostname.endsWith('.vercel.app'))return APP_URL;
 // Keep local network URLs usable when testing with a nearby Quest.
 url.hash='';url.search='';return url.toString();
}

export function isSavedModelId(id:string|null|undefined):id is string{
 if(typeof id!=='string')return false;
 const trimmed=id.trim();
 if(!trimmed||trimmed!==id||trimmed.length>128)return false;
 if(trimmed.startsWith('pending-'))return false;
 if(trimmed.includes('..')||/[\x00-\x20\x7f/\\?#<>'"`]/.test(trimmed))return false;
 return true;
}

export function getIosArBaseURL(current?:string):string{
 if(!current)return APP_URL;
 try{
  const url=new URL(current);
  if(url.protocol!=='http:'&&url.protocol!=='https:')return APP_URL;
  if(url.hostname.endsWith('.vercel.app'))return APP_URL;
  if(url.hostname==='localhost'||url.hostname==='127.0.0.1'||url.hostname==='::1'||url.hostname==='[::1]')return APP_URL;
  url.hash='';url.search='';return url.toString();
 }catch{return APP_URL;}
}

/**
 * Builds the dedicated iPhone/iPad AR preparation URL for a saved model.
 * Always anchors public/Vercel/localhost origins to APP_URL and safely URL-encodes the model ID.
 */
export function buildIosArModelURL(modelId:string|null|undefined,current?:string):string|null{
 if(!isSavedModelId(modelId))return null;
 const base=getIosArBaseURL(current);
 return `${base}?${IOS_AR_MODE_PARAM}=1&${IOS_AR_MODEL_PARAM}=${encodeURIComponent(modelId)}`;
}

/**
 * Parses an incoming page URL for a dedicated iPhone/iPad AR deep link (?ar=1&model=<id>).
 * Rejects missing, empty, pending, path-like, or malformed percent-encoded model IDs.
 */
export function parseIosArLaunchURL(href:string):IosArUrlTarget{
 try{
  const url=new URL(href);
  const arParam=url.searchParams.get(IOS_AR_MODE_PARAM);
  const requested=arParam==='1'||arParam==='true';
  if(!requested)return {requested:false,modelId:null,invalidReason:null};

  // Validate raw query encoding so malformed percent-escapes are rejected instead of replaced with U+FFFD.
  const rawQuery=url.search.startsWith('?')?url.search.slice(1):url.search;
  let hasModelParam=false;
  let rawValue:string|null=null;
  for(const part of rawQuery.split('&')){
   if(!part)continue;
   const eq=part.indexOf('=');
   const rawKey=eq>=0?part.slice(0,eq):part;
   let key:string;
   try{key=decodeURIComponent(rawKey.replace(/\+/g,'%20'));}
   catch{continue;}
   if(key===IOS_AR_MODEL_PARAM){
    hasModelParam=true;
    rawValue=eq>=0?part.slice(eq+1):'';
    break;
   }
  }
  if(!hasModelParam)return {requested:true,modelId:null,invalidReason:'missing-id'};

  let decoded:string;
  try{decoded=decodeURIComponent((rawValue??'').replace(/\+/g,'%20'));}
  catch{return {requested:true,modelId:null,invalidReason:'invalid-id'};}

  if(!isSavedModelId(decoded))return {requested:true,modelId:null,invalidReason:'invalid-id'};
  return {requested:true,modelId:decoded,invalidReason:null};
 }catch{
  return {requested:false,modelId:null,invalidReason:null};
 }
}
