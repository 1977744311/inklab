// entry.js — 模拟器页（index.html）的入口：读 manifest、按「应用 + 座位」装好隔离存储，再装载 /host/inklab.js。
// 存储必须在应用代码运行之前换好，所以页面只加载这个入口，不直接加载 inklab.js。
import { installPlayerStorage } from '/host/lib/player-storage.mjs';

try {
  const info = await (await fetch('/api/manifest')).json();
  const search = new URLSearchParams(location.search);
  const player = Number(search.get('player') || 1);
  if (!Number.isInteger(player) || player < 1 || player > 6) throw new Error('player 必须是 1–6');
  const seat = search.get('hybrid-seat') === '1' ? 'hybrid' : `player-${player}`;
  window.__inklabStorage = installPlayerStorage(window, `${info.config.storageNamespace}-${seat}`);
  if (search.has('clear-cache')) {
    await window.__inklabStorage.clearCache();
    const url = new URL(location.href);
    url.searchParams.delete('clear-cache');
    history.replaceState(null, '', url);
  }
  window.__inklabInitialInfo = info;
  if (search.has('player')) {
    document.title = `InkLab · 玩家 ${player}`;
    const label = document.getElementById('seat-label');
    label.textContent = `玩家 ${player}`;
    label.hidden = false;
  }
  if (search.has('embedded')) document.body.classList.add('player-embedded');
  await import('/host/inklab.js');
} catch (error) {
  window.__inklab = { ready: false, bootError: error.message };
  document.getElementById('meta').textContent = error.message;
}
