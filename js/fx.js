// Mr Priceless CRM - a little life (Rocky, 1 Dec 2026: "add a ton more of those visual and floating
// style animations ... bring it to life a tiny bit more and just have it be funner to look at").
// Floating gold motes behind every page, sparkle bursts on button presses, and a soft glow that
// follows the pointer over cards. All decoration: pointer-events off, and none of it runs for
// people who've asked their device for reduced motion.
(function(){
  "use strict";
  const calm = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (calm) return;
  const rnd = (a, b) => a + Math.random() * (b - a);

  function motes(){
    if (document.getElementById("mp-fx")) return;
    const box = document.createElement("div");
    box.id = "mp-fx";
    box.setAttribute("aria-hidden", "true");
    let html = '<i class="fx-blob b1"></i><i class="fx-blob b2"></i><i class="fx-blob b3"></i>';
    const n = innerWidth < 700 ? 10 : 22;
    for (let i = 0; i < n; i++){
      const size = rnd(3, 9).toFixed(1);
      html += `<span class="fx-mote" style="left:${rnd(0, 100).toFixed(1)}%;--s:${size}px;--d:${rnd(18, 38).toFixed(1)}s;--delay:-${rnd(0, 38).toFixed(1)}s;--x:${rnd(-60, 60).toFixed(0)}px;--o:${rnd(.25, .6).toFixed(2)}"></span>`;
    }
    box.innerHTML = html;
    document.body.prepend(box);
  }

  // Gold sparkle burst where a button is pressed.
  function burst(x, y){
    const n = 10;
    for (let i = 0; i < n; i++){
      const p = document.createElement("span");
      p.className = "fx-spark";
      const a = (Math.PI * 2 * i) / n + rnd(-.3, .3), d = rnd(26, 58);
      p.style.cssText = `left:${x}px;top:${y}px;--tx:${(Math.cos(a) * d).toFixed(1)}px;--ty:${(Math.sin(a) * d).toFixed(1)}px;--sz:${rnd(4, 8).toFixed(1)}px`;
      document.body.appendChild(p);
      setTimeout(() => p.remove(), 750);
    }
  }
  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const b = e.target.closest && e.target.closest(".btn.gold, .btn-gold, .pr-tick, [data-pr-done], .tdl-tick, .tdx-join, .nav-main-item, .pr-add button");
    if (b) burst(e.clientX, e.clientY);
  }, true);

  // Soft glow that follows the pointer over cards.
  const GLOW = ".tdl, .pr-col, .clx-row, .obh-card, .tdx-panel";
  document.addEventListener("pointermove", (e) => {
    const c = e.target.closest && e.target.closest(GLOW);
    if (!c) return;
    const r = c.getBoundingClientRect();
    c.style.setProperty("--mx", `${e.clientX - r.left}px`);
    c.style.setProperty("--my", `${e.clientY - r.top}px`);
  }, { passive: true });

  if (document.body) motes(); else document.addEventListener("DOMContentLoaded", motes);
})();
