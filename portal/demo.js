/* Mr Priceless - the sales demo page (portal/demo.html).
   Shows the client app (portal/?demo) inside a phone, next to what it does,
   so Rocky can walk a prospect through it on a call or send them the link.
   ?name= their business, ?trade= concrete | building | landscaping | painting |
   plastering | roofing | fencing, ?place= nz | au, ?am= our person's name.
   On a phone it just opens the app full screen. Nothing here is real. */
(function(){
  "use strict";
  var qs = new URLSearchParams(location.search);
  var KEYS = ["name", "trade", "place", "am"];
  function appUrl(framed){
    var p = new URLSearchParams();
    p.set("demo", "1");
    KEYS.forEach(function(k){ var v = (qs.get(k) || "").trim(); if (v) p.set(k, v); });
    if (framed) p.set("framed", "1");
    return "./?" + p.toString();
  }
  // Phones (and small windows) get the real thing, full screen.
  if (matchMedia("(max-width: 820px)").matches){ location.replace(appUrl(false)); return; }

  var frame = document.getElementById("dm-frame");
  frame.src = appUrl(true);

  // The phone scales down to fit the window, never up.
  var scaleBox = document.getElementById("dm-scale");
  function fit(){
    var k = Math.min(1, (innerHeight - 96) / 880, (innerWidth * 0.48) / 430);
    k = Math.max(0.55, k);
    scaleBox.style.setProperty("--k", k.toFixed(3));
  }
  fit(); addEventListener("resize", fit);

  if (window.mpWaves) window.mpWaves(document.getElementById("dm-waves"), { dim: true });

  // The phone's clock shows the real time.
  var clock = document.getElementById("dm-clock");
  function tick(){ var d = new Date(); clock.textContent = d.getHours() % 12 || 12; clock.textContent += ":" + String(d.getMinutes()).padStart(2, "0"); }
  tick(); setInterval(tick, 15000);

  document.getElementById("dm-newlead").addEventListener("click", function(){
    try { frame.contentWindow.postMessage({ mpDemo: "new-lead" }, location.origin); } catch(e){}
  });
  document.getElementById("dm-reset").addEventListener("click", function(){ frame.src = appUrl(true); });

  // "Show it with their business": changes the name / trade / country and reloads the app.
  var name = document.getElementById("dm-name"), trade = document.getElementById("dm-trade"), place = document.getElementById("dm-place");
  name.value = qs.get("name") || "";
  trade.value = qs.get("trade") || "building";
  place.value = qs.get("place") || "nz";
  var t = null;
  function apply(){
    qs.set("name", name.value.trim()); qs.set("trade", trade.value); qs.set("place", place.value);
    KEYS.forEach(function(k){ if (!qs.get(k)) qs.delete(k); });
    history.replaceState(null, "", location.pathname + "?" + qs.toString());
    frame.src = appUrl(true);
  }
  name.addEventListener("input", function(){ clearTimeout(t); t = setTimeout(apply, 600); });
  trade.addEventListener("change", apply);
  place.addEventListener("change", apply);
})();
