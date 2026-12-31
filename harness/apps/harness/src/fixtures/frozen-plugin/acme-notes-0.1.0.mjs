/**
 * 凍結的舊插件：部署方照 nexus v0.8.0 的契約自己寫、編成單一檔案、已經出貨的那一種。
 *
 * **測試紅了，要改的是底座，或把那個服務的契約版本升 major；不是改這個檔。** 改了它，就沒有東西替已經裝在部署方機器上的插件說話。
 * 契約升了 major 之後，這顆本來就不該再掛得上：檔留著不改，它那條測試改成斷言「版本不合」的結果，另外凍一顆新的放在旁邊，檔名帶它的版本。
 *
 * 所以它不 import 任何東西，zod 用到的部分（`zod/mini`）也是當時那一版編在裡面：跟著 repo 一起升級的程式碼，一行都不能有。
 * 它用到的每個宿主方法都進了工具或命令的回覆，由 `per-thread.integration.frozen-plugin.test.ts` 逐字比對。
 */

/* eslint-disable */
/*! zod 4.6.7（zod/mini 的 strictObject、string、_default）

MIT License

Copyright (c) 2025 Colin McDonnell

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
var zod=(()=>{var D=Object.defineProperty;var Ae=Object.getOwnPropertyDescriptor;var Me=Object.getOwnPropertyNames;var Ee=Object.prototype.hasOwnProperty;var Se=(e,t)=>{for(var r in t)D(e,r,{get:t[r],enumerable:!0})},Ie=(e,t,r,n)=>{if(t&&typeof t=="object"||typeof t=="function")for(let o of Me(t))!Ee.call(e,o)&&o!==r&&D(e,o,{get:()=>t[o],enumerable:!(n=Ae(t,o))||n.enumerable});return e};var Oe=e=>Ie(D({},"__esModule",{value:!0}),e);var it={};Se(it,{_default:()=>Pe,strictObject:()=>we,string:()=>Ze});function Y(e,t){return typeof t=="bigint"?t.toString():t}var L=class{constructor(t){this._getter=t,this._value=void 0}get value(){let t=this._getter;return t!==void 0&&(this._value=t(),this._getter=void 0),this._value}};function q(e){return new L(e)}function Q(e,t,r){Object.defineProperty(e,t,{value:r,writable:!0,enumerable:!0,configurable:!0})}var N="captureStackTrace"in Error?Error.captureStackTrace:(...e)=>{};function S(e){return typeof e=="object"&&e!==null&&!Array.isArray(e)}function ee(e){if(S(e)===!1)return!1;let t=e.constructor;if(t===void 0||typeof t!="function")return!0;let r=t.prototype;return!(S(r)===!1||Object.prototype.hasOwnProperty.call(r,"isPrototypeOf")===!1)}function F(e){return ee(e)?{...e}:Array.isArray(e)?[...e]:e instanceof Map?new Map(e):e instanceof Set?new Set(e):e}function I(e,t,r){let n=new e._zod.constr(t??e._zod.def);return(!t||r?.parent)&&(n._zod.parent=e),n}function M(e){let t=e;if(!t)return{};if(typeof t=="string")return{error:()=>t};if(t?.message!==void 0){if(t?.error!==void 0)throw new Error("Cannot specify both `message` and `error` params");t.error=t.message}return delete t.message,typeof t.error=="string"?{...t,error:()=>t.error}:t}function te(e){return Object.keys(e).filter(t=>e[t]._zod.optin!==void 0&&e[t]._zod.optout==="optional")}function v(e,t=0){if(e.aborted===!0)return!0;for(let r=t;r<e.issues.length;r++)if(e.issues[r]?.continue!==!0)return!0;return!1}function re(e,t=0){if(e.aborted===!0)return!0;for(let r=t;r<e.issues.length;r++)if(e.issues[r]?.continue===!1)return!0;return!1}function ne(e,t){return t.map(r=>{var n;return(n=r).path??(n.path=[]),r.path.unshift(e),r})}function A(e){return typeof e=="string"?e:e?.message}function U(e,t,r){var n;for(let o=t;o<e.length;o++)(n=e[o]).schema??(n.schema=r)}function Z(e,t,r){var n;let o=e.inst?._zod?.traits;o?.has("$ZodType")&&(o.has("$ZodCheck")?(n=e).schema??(n.schema=e.inst):e.schema=e.inst);let s=e.schema!==e.inst?e.schema?._zod.def?.error:void 0,f=e.message?e.message:A(e.inst?._zod.def?.error?.(e))??A(s?.(e))??A(t?.error?.(e))??A(r.customError?.(e))??A(r.localeError?.(e))??"Invalid input",i={};for(let u of Object.keys(e))u==="inst"||u==="schema"||u==="continue"||u==="input"||u==="__proto__"||(i[u]=e[u]);return i.path??(i.path=[]),i.message=f,t?.reportInput&&(i.input=e.input),i}function oe(e,t){for(let r in t){let n=Object.getOwnPropertyDescriptor(t,r);n.get?Object.defineProperty(e,r,{...n,enumerable:!1}):Ce(e,r,n.value)}}function b(e,t,r,n=!0){return Object.defineProperty(e,t,{configurable:!0,writable:!0,enumerable:n,value:r}),r}function ie(e,t,r){return b(e,t,r,!1)}function Ce(e,t,r){Object.defineProperty(e,t,{configurable:!0,get(){return this==null?r:b(this,t,r.bind(this))},set(n){b(this,t,n)}})}function Re(e,t){let r=Object.getPrototypeOf(e);return t in r?void 0:r}var j,z=!1,Te={configurable:!0,get(){z=!0}};function B(e,t,r){let n=Object.getPrototypeOf(e._zod);if(t in n&&j!==e._zod){j=void 0;return}j=e._zod,Object.defineProperty(n,t,{configurable:!0,get(){Object.defineProperty(this,t,Te);let o=z;z=!1;try{let s=r(this);return z?delete this[t]:Object.defineProperty(this,t,{configurable:!0,writable:!0,value:s}),z=z||o,s}catch(s){throw delete this[t],z=z||o,s}},set(o){Object.defineProperty(this,t,{configurable:!0,writable:!0,value:o})}})}function se(e,t,r,n){let o=Re(e,t);o&&Object.defineProperty(o,t,{configurable:!0,get(){let s={configurable:!0,writable:!0,enumerable:n,value:void 0};return Object.defineProperty(this,t,s),s.value=r(this),Object.defineProperty(this,t,s),s.value},set(s){Object.defineProperty(this,t,{configurable:!0,writable:!0,enumerable:n,value:s})}})}var ce;var K={value:void 0,enumerable:!1},ue="captureStackTrace"in Error?Error:null;function De(e){let t=ue;if(t){let r=t.stackTraceLimit;if(typeof r=="number"){try{t.stackTraceLimit=0}catch{return ue=null,new e}try{return new e}finally{t.stackTraceLimit=r}}}return new e}function _(e,t,r,n){let o={};function s(a){this.def=a,this.constr=p,this.traits=new Set}s.prototype=o;let f=r,i=f&&new WeakSet;function u(a,d){if(a._zod){if(a._zod.traits.has(e))return}else{K.value=new s(d);try{Object.defineProperty(a,"_zod",K)}finally{K.value=void 0}}if(a._zod.traits.add(e),t(a,d),i){let h=Object.getPrototypeOf(a),g=a._zod.constr.prototype,x=h;for(;x&&x!==g;)x=Object.getPrototypeOf(x);let y=x??h;i.has(y)||(i.add(y),oe(y,f))}let m=p.prototype;for(let h in m)Object.prototype.hasOwnProperty.call(m,h)&&(h in a||(a[h]=m[h].bind(a)))}let c=n?.Parent??Object;class l extends c{}Object.defineProperty(l,"name",{value:e});function p(a){let d=n?.Parent?De(l):this;u(d,a);let m=d._zod.deferred;if(m){for(let g of m)g();d._zod.deferred=void 0}let h=globalThis.__zod_globalConfig?.postProcessor;return h&&h(d),d}return Object.defineProperty(p,"init",{value:u}),Object.defineProperty(p,Symbol.hasInstance,{value:a=>n?.Parent&&a instanceof n.Parent?!0:a?._zod?.traits?.has(e)}),Object.defineProperty(p,"name",{value:e}),p}var $=class extends Error{constructor(){super("Encountered Promise during synchronous parse. Use .parseAsync() instead.")}};(ce=globalThis).__zod_globalConfig??(ce.__zod_globalConfig={});var O=globalThis.__zod_globalConfig;function P(e){return e&&Object.assign(O,e),O}function je(){let e=this._zod;return e.message??(e.message=JSON.stringify(e.def,Y,2)),e.message}function Le(e){this._zod.message=e}var Ne={get:je,set:Le,enumerable:!0,configurable:!0},V={value:void 0,enumerable:!1},le=new WeakSet([Object.prototype,Error.prototype]),pe=(e,t)=>{e.name="$ZodError",V.value=t,Object.defineProperty(e,"issues",V),V.value=void 0,Object.defineProperty(e,"message",Ne);let r=Object.getPrototypeOf(e);le.has(r)||(le.add(r),Object.defineProperty(r,"toString",{configurable:!0,enumerable:!1,get(){let n=()=>this.message;return Object.defineProperty(this,"toString",{value:n,configurable:!0,writable:!0}),n},set(n){Object.defineProperty(this,"toString",{value:n,configurable:!0,writable:!0})}}))},at=_("$ZodError",pe),E=_("$ZodError",pe,void 0,{Parent:Error});var Ue=e=>{let t=(r,n,o,s)=>{let f=o?{...o,async:!1}:{async:!1},i=r._zod.run({value:n,issues:[]},f);if(i instanceof Promise)throw new $;if(i.issues.length){let u=new(s?.Err??e)(i.issues.map(c=>Z(c,f,P())));throw N(u,s?.callee??t),u}return i.value};return t},X=Ue(E),Be=e=>{let t=async(r,n,o,s)=>{let f=o?{...o,async:!0}:{async:!0},i=r._zod.run({value:n,issues:[]},f);if(i instanceof Promise&&(i=await i),i.issues.length){let u=new(s?.Err??e)(i.issues.map(c=>Z(c,f,P())));throw N(u,s?.callee??t),u}return i.value};return t},G=Be(E),Ke=e=>(t,r,n)=>{let o=n?{...n,async:!1}:{async:!1},s=t._zod.run({value:r,issues:[]},o);if(s instanceof Promise)throw new $;return s.issues.length?fe(e,s.issues,o):{success:!0,data:s.value}},W=Ke(E);function fe(e,t,r){let n;return{success:!1,get error(){return n||(n=new e(t.map(o=>Z(o,r,P()))),t=void 0,r=void 0),n},set error(o){n=o,t=void 0,r=void 0}}}var Ve=e=>async(t,r,n)=>{let o=n?{...n,async:!0}:{async:!0},s=t._zod.run({value:r,issues:[]},o);return s instanceof Promise&&(s=await s),s.issues.length?fe(e,s.issues,o):{success:!0,data:s.value}},H=Ve(E);var de=/^[\s\S]{0,}$/;var he={major:4,minor:6,patch:7};var k=_("$ZodType",(e,t)=>{var r;e??(e={}),e._zod.def=t,e._zod.bag=e._zod.bag||{},e._zod.version=he;let n=e._zod.def.checks,o=e._zod.traits.has("$ZodCheck")?[e,...n??[]]:n?.length?[...n]:[];for(let s of o)for(let f of s._zod.onattach)f(e);if(o.length===0)(r=e._zod).deferred??(r.deferred=[]),e._zod.deferred?.push(()=>{e._zod.run=e._zod.parse});else{let s=(i,u,c)=>{if(i.memo)return i;let l=v(i),p;for(let a of u){if(a._zod.def.when){if(re(i)||!a._zod.def.when(i))continue}else if(l)continue;let d=i.issues.length,m=a._zod.check(i);if(m instanceof Promise&&c?.async===!1)throw new $;if(p||m instanceof Promise)p=(p??Promise.resolve()).then(async()=>{await m,i.issues.length!==d&&(U(i.issues,d,e),l||(l=v(i,d)))});else{if(i.issues.length===d)continue;U(i.issues,d,e),l||(l=v(i,d))}}return p?p.then(()=>i):i},f=(i,u,c)=>{if(v(i))return i.aborted=!0,i;let l=s(u,o,c);if(l instanceof Promise){if(c.async===!1)throw new $;return l.then(p=>e._zod.parse(p,c))}return e._zod.parse(l,c)};e._zod.run=(i,u)=>{if(u.skipChecks)return e._zod.parse(i,u);if(u.direction==="backward"){let l=e._zod.parse({value:i.value,issues:[]},{...u,skipChecks:!0});return l instanceof Promise?l.then(p=>f(p,i,u)):f(l,i,u)}let c=e._zod.parse(i,u);if(c instanceof Promise){if(u.async===!1)throw new $;return c.then(l=>s(l,o,u))}return s(c,o,u)}}},{get"~standard"(){return ie(this,"~standard",We(this))},set"~standard"(e){b(this,"~standard",e)}}),ge=(e,t)=>e.issues.length?{issues:e.issues.map(r=>Z(r,t,P()))}:{value:e.value};async function Ge(e,t){let r={async:!0};return ge(await e._zod.run({value:t,issues:[]},r),r)}function We(e){return{validate:t=>{let r={async:!1};try{let n=e._zod.run({value:t,issues:[]},r);if(!(n instanceof Promise))return ge(n,r)}catch{}return Ge(e,t)},vendor:"zod",version:1}}var xe=_("$ZodString",(e,t)=>{k.init(e,t),e._zod.pattern=t.pattern??de,e._zod.parse=(r,n)=>{if(t.coerce)try{r.value=String(r.value)}catch{}return typeof r.value=="string"||r.issues.push({expected:"string",code:"invalid_type",input:r.value,inst:e}),r}});var $e=_("$ZodNever",(e,t)=>{k.init(e,t),e._zod.parse=(r,n)=>(r.issues.push({expected:"never",code:"invalid_type",input:r.value,inst:e}),r)});function C(e,t,r,n,o,s){let f=r in n,i=s==="optional";if(!(!f&&i&&o==="optional")){if(e.issues.length){if(o!==void 0&&i&&!f)return;t.issues.push(...ne(r,e.issues))}if(!f&&o===void 0){e.issues.length||t.issues.push({code:"invalid_type",expected:"nonoptional",input:void 0,path:[r]});return}e.value===void 0?(f||o==="defaulted"&&!i)&&(t.value[r]=void 0):t.value[r]=e.value}}var He=[];function Je(e){let t=Object.keys(e.shape),r=Object.getOwnPropertySymbols(e.shape),n=r.length?r:He,o=n.length?[...t,...n]:t;for(let f of o)if(!e.shape?.[f]?._zod?.traits?.has("$ZodType"))throw new Error(`Invalid element at key "${String(f)}": expected a Zod schema`);let s=te(e.shape);return{...e,allKeys:o,symbolKeys:n,keySet:new Set(t),numKeys:t.length,optionalKeys:new Set(s)}}function Ye(e,t,r,n,o,s,f){let i=[],u=o.keySet,c=o.catchall._zod,l=c.def.type,p=c.optin,a=c.optout,d=0;for(let m in t){if(f&&r.issues.length!==d){if(v(r,d))break;d=r.issues.length}if(u.has(m))continue;if(m==="__proto__"){l==="never"&&i.push(m);continue}if(l==="never"){i.push(m);continue}let h=c.run({value:t[m],issues:[]},n);h instanceof Promise?e.push(h.then(g=>C(g,r,m,t,p,a))):C(h,r,m,t,p,a)}return i.length&&r.issues.push({code:"unrecognized_keys",keys:i,input:t,inst:s,continue:!0}),e.length?Promise.all(e).then(()=>r):r}var ze=_("$ZodObject",(e,t)=>{k.init(e,t);let r=Object.getOwnPropertyDescriptor(t,"shape"),n=r?.get?r.get.raw:t.shape??{};if(n){let c=()=>{let l={...n};return Object.defineProperty(t,"shape",{value:l}),c.raw=l,l};c.raw=n,Object.defineProperty(t,"shape",{get:c})}let o=q(()=>Je(t));B(e,"propValues",c=>{let l=c.def.shape,p={};for(let a in l){let d=l[a]._zod;if(d.values){Object.prototype.hasOwnProperty.call(p,a)||Q(p,a,new Set);for(let m of d.values)p[a].add(m);d.optin!==void 0&&p[a].add(void 0)}}return p});let s=S,f=t.catchall,i,u=O.memoizer;u?.attach(e),e._zod.parse=(c,l)=>{i??(i=o.value);let p=c.value;if(!s(p))return c.issues.push({expected:"object",code:"invalid_type",input:p,inst:e}),c;c.value=u?u.alloc(e,c,{},l):{};let a=[],d=i.shape,m=l?.abortEarly,h=c.issues.length;for(let g of i.allKeys){if(m&&c.issues.length!==h){if(v(c,h))break;h=c.issues.length}if(g==="__proto__")continue;let x=d[g],y=x._zod.optin,J=x._zod.optout,T=x._zod.run({value:p[g],issues:[]},l);T instanceof Promise?a.push(T.then(ke=>C(ke,c,g,p,y,J))):C(T,c,g,p,y,J)}return f?Ye(a,p,c,l,o.value,e,m===!0):a.length?Promise.all(a).then(()=>c):c}});var be=_("$ZodDefault",(e,t)=>{k.init(e,t),e._zod.optin="defaulted",B(e,"values",r=>r.def.innerType._zod.values),e._zod.parse=(r,n)=>{if(n.direction==="backward")return t.innerType._zod.run(r,n);if(r.value===void 0)return r.value=t.defaultValue,r;let o=t.innerType._zod.run(r,n);return o instanceof Promise?o.then(s=>_e(s,t)):_e(o,t)}});function _e(e,t){return e.value===void 0&&(e.value=t.defaultValue),e}function qe(e){return e.checks&&(e.checks=[...e.checks]),e}function ve(e,t){return new e(qe({type:"string",...M(t)}))}function ye(e,t){return new e({type:"never",...M(t)})}var R=_("ZodMiniType",(e,t)=>{if(!e._zod)throw new Error("Uninitialized schema in ZodMiniType.");k.init(e,t),e.def=t,e.type=t.type},{get with(){return this.check},set with(e){b(this,"with",e)},parse(e,t){return X(this,e,t,{callee:this.parse})},parseAsync(e,t){return G(this,e,t,{callee:this.parseAsync})},safeParse(e,t){return W(this,e,t)},safeParseAsync(e,t){return H(this,e,t)},check(...e){let t=this.def;return this.clone({...t,checks:[...t.checks??[],...e.map(r=>typeof r=="function"?{_zod:{check:r,def:{check:"custom"},onattach:[]}}:r)]},{parent:!0})},clone(e,t){return I(this,e,t)},brand(){return this},register(e,t){return e.add(this,t),this},apply(e,...t){return t.length===0?e(this):e(this,...t)}}),et=_("ZodMiniString",(e,t)=>{xe.init(e,t),R.init(e,t)});function Ze(e){return ve(et,e)}var tt=_("ZodMiniNever",(e,t)=>{$e.init(e,t),R.init(e,t)});function rt(e){return ye(tt,e)}var nt=_("ZodMiniObject",(e,t)=>{ze.init(e,t),R.init(e,t),se(e,"shape",r=>r._zod.def.shape,!1)});function we(e,t){return new nt({type:"object",shape:e,catchall:rt(),...M(t)})}var ot=_("ZodMiniDefault",(e,t)=>{be.init(e,t),R.init(e,t)});function Pe(e,t){return new ot({type:"default",innerType:e,get defaultValue(){return typeof t=="function"?t():F(t)}})}return Oe(it);})();

const configSchema = zod.strictObject({
  signature: zod._default(zod.string(), '（未署名）'),
});

export const manifest = {
  id: 'acme-notes',
  version: '0.1.0',
  owner: 'ACME 資訊室',
  provides: [],
  consumes: [
    { token: 'tools', range: '^2.0.0' },
    { token: 'fs', range: '^2.0.0' },
    { token: 'sessionLookup', range: '^1.0.0' },
    { token: 'commands', range: '^1.0.0' },
  ],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
};

export function apply(handles, config) {
  const { tools, fs, sessionLookup, commands, log } = handles;
  let settled = '還沒有';

  tools.register({
    name: 'acme_note',
    description: 'Append one line to a note file and return the whole file.',
    parameters: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { path: { type: 'string' }, line: { type: 'string' } },
      required: ['path', 'line'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const found = fs.forCall(exec);
      if (found.kind !== 'ok') return { ok: false, content: `fs：${found.kind}` };
      const session = sessionLookup.forCall(exec);
      if (session.kind !== 'ok') return { ok: false, content: `sessionLookup：${session.kind}` };

      const backend = found.fs.backend();
      const before = await backend.readRaw(args.path).catch(() => ({}));
      const old = before.data === undefined ? '' : [before.data.content].flat().join('\n');
      const written = await backend.write(args.path, `${old}${args.line}${config.signature}\n`);
      if (written.error !== undefined) return { ok: false, content: written.error };
      const after = await backend.readRaw(args.path);

      return {
        ok: true,
        content: JSON.stringify({
          text: [after.data.content].flat().join('\n'),
          callId: exec.callId,
          threadId: exec.threadId,
          sessionId: session.log.sessionId,
          hasContainment: fs.hasContainment(),
          hasWorkspace: found.fs.hasWorkspace(),
          workspaceRoot: found.fs.workspaceRoot(),
          sameRootForThread: fs.forThread(exec.threadId).workspaceRoot(),
        }),
      };
    },
  });

  tools.onResult((exec, result) => {
    if (exec.name !== 'acme_note') return;
    settled = `${exec.callId} ${exec.args.line} ${result.isError ? '失敗' : '成功'}`;
  });

  commands.register({
    name: 'acme-notes',
    description: '看最近一次記了什麼。',
    handler: ({ rawInput, sessionLog }) => ({
      kind: 'success',
      text: `${sessionLog.sessionId}${rawInput}：${settled}`,
    }),
  });

  log.info(`acme-notes 掛上，署名「${config.signature}」`);
}
