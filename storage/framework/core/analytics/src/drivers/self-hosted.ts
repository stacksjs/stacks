/**
 * Self-Hosted Analytics Driver
 *
 * This driver generates a minimal, privacy-focused tracking script
 * that sends analytics data to your own API endpoint.
 *
 * Features:
 * - No cookies required
 * - Privacy-focused (zero PII, strips non-UTM query params)
 * - Do Not Track support
 * - `navigator.sendBeacon()` with `fetch(..., { keepalive: true })` fallback
 * - Page view + SPA (`history.pushState` / `popstate`) navigation tracking
 * - Custom event tracking via `window.stacksAnalytics.track(name, props)`
 * - Outbound link tracking (optional)
 * - Hash-based routing support (optional)
 */

import type { AnalyticsHeadTag } from './shared'
import { renderHeadTags } from './shared'

export interface SelfHostedConfig {
  /** Site ID for tracking */
  siteId: string
  /** API endpoint URL for collecting analytics */
  apiEndpoint: string
  /** Honor Do Not Track browser setting */
  honorDnt?: boolean
  /** Track hash changes as page views */
  trackHashChanges?: boolean
  /** Track outbound link clicks */
  trackOutboundLinks?: boolean
}

/**
 * Build the self-hosted head tags.
 *
 * Compatible with the Stacks/BunPress docs `head` array format. Values are raw;
 * escaping happens when the tags are rendered. Inline `<script>` tags omit
 * `defer` (which browsers ignore on inline scripts) and carry a
 * `data-stacks-analytics="self-hosted"` marker so head injection detects
 * duplicates reliably.
 */
export function getSelfHostedAnalyticsHead(config: SelfHostedConfig): AnalyticsHeadTag[] {
  if (!config.siteId || !config.apiEndpoint)
    return []

  return [
    ['script', {
      'data-stacks-analytics': 'self-hosted',
      'data-site': config.siteId,
      'data-api': config.apiEndpoint,
      'innerHTML': generateInlineScript(config),
    }],
  ]
}

/**
 * Generate the self-hosted analytics tracking script
 */
export function generateSelfHostedScript(config: SelfHostedConfig): string {
  const tags = getSelfHostedAnalyticsHead(config)

  if (!tags.length)
    return ''

  return `<!-- Stacks Self-Hosted Analytics -->\n${renderHeadTags(tags)}`
}

/**
 * Generate just the inline script content (without script tags)
 */
function generateInlineScript(config: SelfHostedConfig): string {
  const honorDnt = config.honorDnt ? `if(n.doNotTrack==="1"||w.doNotTrack==="1")return;` : ''
  const hashTracking = config.trackHashChanges ? `w.addEventListener('hashchange',pv);` : ''
  const hashSuffix = config.trackHashChanges ? `+location.hash` : ''
  const outboundTracking = config.trackOutboundLinks
    ? `d.addEventListener('click',function(e){var a=e.target&&e.target.closest?e.target.closest('a'):null;if(a&&a.hostname&&a.hostname!==location.hostname){t('outbound',{url:a.origin+a.pathname});}});`
    : ''

  // Strip sensitive query parameters (OAuth tokens, session IDs, search terms)
  // while preserving campaign UTM attribution parameters.
  return `(function(){
'use strict';
var d=document,w=window,n=navigator,s=d.currentScript;
if(!s||w.__stacksAnalyticsInit)return;
w.__stacksAnalyticsInit=1;
var site=s.dataset.site,api=s.dataset.api;
${honorDnt}
var sid=Math.random().toString(36).slice(2);
var utmKeys=['utm_source','utm_medium','utm_campaign','utm_term','utm_content'];
function getUtm(){
var out={},qs=new URLSearchParams(location.search);
for(var i=0;i<utmKeys.length;i++){var k=utmKeys[i],v=qs.get(k);if(v)out[k]=v;}
return out;
}
function safeUrl(){
var utm=getUtm(),kept=new URLSearchParams();
for(var k in utm)kept.set(k,utm[k]);
var q=kept.toString();
return location.origin+location.pathname+(q?'?'+q:'')${hashSuffix};
}
function send(payload){
var endpoint=api.replace(/\\/+$/,'')+'/collect';
var body=JSON.stringify(payload);
if(n.sendBeacon){
try{
var blob=new Blob([body],{type:'application/json'});
if(n.sendBeacon(endpoint,blob))return;
}catch(_){}
}
if(w.fetch){
w.fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:body,keepalive:true}).catch(function(){});
}
}
function t(e,p){
var safeRef=d.referrer?d.referrer.split('?')[0].split('#')[0]:'';
var utm=getUtm();
var props=Object.assign({},utm,p||{});
send({s:site,sid:sid,e:e,p:props,u:safeUrl(),r:safeRef,t:d.title,sw:screen.width,sh:screen.height});
}
var lastUrl='';
function pv(){
var u=safeUrl();
if(u===lastUrl)return;
lastUrl=u;
t('pageview');
}
var origPush=w.history&&w.history.pushState;
if(origPush){
w.history.pushState=function(){
var res=origPush.apply(this,arguments);
pv();
return res;
};
}
w.addEventListener('popstate',pv);
${hashTracking}
${outboundTracking}
if(d.readyState==='complete')pv();
else w.addEventListener('load',pv);
w.stacksAnalytics={track:function(name,props){t('event',{name:name,properties:props||{}});},pageview:pv};
})();`
}
