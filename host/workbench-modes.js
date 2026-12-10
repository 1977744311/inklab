// workbench-modes.js — 页首「模拟器 / USB 真机 / 真机 + 模拟器」三个页面的切换链接，切换时带上该保留的 URL 参数（PAGE_PARAMS）。

import { forwardedParams } from '/host/lib/page-params.mjs';

const nav = document.querySelector('.workbench-modes');
const initial = new URLSearchParams(location.search);

// A popped-out player still belongs to its multiplayer grid.
if (nav && window === window.top && !(window.opener && initial.has('player'))) {
  const mode = nav.dataset.mode || 'simulator';
  const active = mode === 'device' && initial.get('simulator') === '1' ? 'hybrid' : mode;
  const modes = [['simulator', '模拟器'], ['device', 'USB 真机'], ['hybrid', '真机 + 模拟器']];
  const links = modes.map(([id, label]) => {
    const link = document.createElement('a');
    link.textContent = label;
    if (id === active) link.setAttribute('aria-current', 'page');
    return link;
  });
  const home = document.querySelector('[data-workbench-home]');

  function syncLinks() {
    const options = forwardedParams(location.search);
    const query = options.size ? `?${options}` : '';
    const [simulator, device, combined] = links;
    simulator.href = `/${query}`;
    device.href = `/device${query}`;
    options.set('simulator', '1');
    combined.href = `/device?${options}`;
    if (home) home.href = simulator.href;
  }

  syncLinks();
  nav.replaceChildren(...links);
  nav.hidden = false;
  // The runtime picker updates the URL in place. Refresh native link targets
  // when focused or activated, including middle-click and the context menu.
  for (const event of ['focusin', 'pointerdown', 'click']) nav.addEventListener(event, syncLinks);
}
