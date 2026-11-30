import{c as n}from"./createLucideIcon-Ct1OMUOG.js";import{ak as a}from"./SkillsTab-CDodwkRE.js";/**
 * @license lucide-react v1.23.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const i=[["path",{d:"M16 3h5v5",key:"1806ms"}],["path",{d:"M8 3H3v5",key:"15dfkv"}],["path",{d:"M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3",key:"1qrqzj"}],["path",{d:"m15 9 6-6",key:"ko1vev"}]],s=n("split",i),M="application/x-orx-agent",u="application/x-orx-system-node",d="application/x-orx-route-node",x="application/x-orx-frame-node",l="application/x-orx-human-node",E="application/x-orx-experiment-node";function m(o){var t;if(!o.route)return"还没选判断方式";if(o.route.on==="agent"){const r=(t=o.route.criteria)==null?void 0:t.trim();return r?`流程管控智能体按标准判断：${r}`:"还没写判断标准"}const e=a(o);return o.route.on==="failure"?`任一直接前置执行失败即走「${e[0].label}」分支`:`前置结论为「${o.route.verdictIs==="blocked"?"有问题":"通过"}」时走「${e[0].label}」分支`}export{M as A,E,x as F,l as H,d as R,s as S,u as a,m as r};
