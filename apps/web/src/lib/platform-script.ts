// Before the first paint: which client the page runs in (desktop app, mobile app, browser), on which
// system, active theme/skin, and whether frosted glass is enabled, as <html data-client data-os data-theme
// data-skin data-glass data-native-glass>, so native-feel, dark-mode, and glass rules in globals.css apply
// synchronously without FOUC.
// Mobile app 1.0.156+ floats its tab bar over a full-bleed web view; the shell marks <html> with
// memento-native-shell / memento-glass-tabbar from a document-start script, but Android runs that script from
// onPageStarted, sometimes before <html> exists, so the classes never land and pages slide under the tab bar.
// Set them here too (from MementoMobile/<version> in the user agent), before React hydrates.
export const PLATFORM_SCRIPT = `(function(){try{var d=document.documentElement,u=navigator.userAgent||"",w=window;
var c=w.mementoDesktop&&w.mementoDesktop.isDesktop?"desktop":(/MementoMobile/.test(u)||w.ReactNativeWebView)?"mobile":"web";
var o=/HarmonyOS|OpenHarmony/.test(u)?"harmony":/Android/.test(u)?"android":/iPhone|iPad|iPod/.test(u)||(/Macintosh/.test(u)&&navigator.maxTouchPoints>1)?"ios":/Mac OS X|Macintosh/.test(u)?"mac":/Windows/.test(u)?"windows":/CrOS/.test(u)?"chromeos":/Linux/.test(u)?"linux":"other";
var g="on",t="",s="aurora";try{if(localStorage.getItem("dr_glass")==="off")g="off";var st=localStorage.getItem("dr_theme");if(st==="light"||st==="dark")t=st;var ss=localStorage.getItem("dr_skin");if(ss==="aurora"||ss==="arc"||ss==="baseline")s=ss;}catch(e){}
if(!t){try{t=w.matchMedia&&w.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}catch(e){t="light";}}
d.setAttribute("data-client",c);d.setAttribute("data-os",o);d.setAttribute("data-glass",g);
d.setAttribute("data-theme",t);d.setAttribute("data-skin",s);
d.setAttribute("data-native-glass",w.mementoDesktop&&w.mementoDesktop.nativeGlass?"1":"0");
var m=/MementoMobile\\/(\\d+)\\.(\\d+)\\.(\\d+)/.exec(u);
if(m&&d.classList&&(+m[1]*1e6+ +m[2]*1e3+ +m[3])>=1000156)d.classList.add("memento-native-shell","memento-glass-tabbar");
if(c==="mobile"&&typeof document.querySelectorAll==="function"){
var vp="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover";
var lockVp=function(){try{var list=document.querySelectorAll('meta[name="viewport"],meta[name="VIEWPORT"]');var hasOwned=false;for(var i=0;i<list.length;i++){var el=list[i];if(el&&(!el.getAttribute||el.getAttribute("data-memento-vp")!=="1")){hasOwned=true;}}for(var j=0;j<list.length;j++){var mEl=list[j];if(!mEl)continue;if(hasOwned&&mEl.getAttribute&&mEl.getAttribute("data-memento-vp")==="1"){if(mEl.parentNode)mEl.parentNode.removeChild(mEl);continue;}if(mEl.getAttribute&&mEl.getAttribute("content")!==vp){mEl.setAttribute("content",vp);}}}catch(e){}};
lockVp();
if(!w.__memento_native_helpers_installed){
if(typeof document.addEventListener==="function"){
document.addEventListener("DOMContentLoaded",lockVp,{once:true});
var stopG=function(ev){try{if(d.getAttribute&&d.getAttribute("data-overlay")==="1")return;if(ev&&ev.cancelable)ev.preventDefault();}catch(e){}};
document.addEventListener("gesturestart",stopG,{passive:false});
document.addEventListener("gesturechange",stopG,{passive:false});
}
if(typeof MutationObserver==="function"){
var isMetaMut=function(muts){if(!muts||!muts.length)return true;for(var i=0;i<muts.length;i++){var r=muts[i];if(!r)continue;if(r.type==="attributes"){var t=r.target;if(!t||!t.nodeName||String(t.nodeName).toUpperCase()==="META")return true;continue;}var a=r.addedNodes;if(a&&a.length){for(var j=0;j<a.length;j++){var n=a[j];if(n&&n.nodeName&&String(n.nodeName).toUpperCase()==="META")return true;}}}return false;};
var watchHead=function(){var h=document.head;if(!h)return false;new MutationObserver(function(muts){if(isMetaMut(muts))lockVp();}).observe(h,{childList:true,attributes:true,attributeFilter:["content"]});return true;};
if(!watchHead()&&d){var wh=new MutationObserver(function(){if(watchHead()){lockVp();wh.disconnect();}});wh.observe(d,{childList:true});}
}
if(w.addEventListener){
w.addEventListener("pageshow",lockVp);
w.addEventListener("memento_app_active",lockVp);
if(w.visualViewport&&w.visualViewport.addEventListener){w.visualViewport.addEventListener("resize",function(){try{if(w.visualViewport.scale>1.01){lockVp();if(w.scrollX>0&&w.scrollTo)w.scrollTo(0,w.scrollY||0);}}catch(e){}});}
}
}
}}catch(e){}})();`;
