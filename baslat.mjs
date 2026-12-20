// Jarvis ile Multiverse Jukebox'ı aynı serviste, ayrı süreçler olarak çalıştırır.
import { spawn } from 'node:child_process';
const botlar = [['Jarvis', 'bot.mjs', {}], ['Jukebox', 'jukebox.mjs', { PORT: '' }]]; // port Jarvis'in
const acik = new Map(); let kapaniyor = false;
function ac([ad, dosya, ek], n = 0) {
  if (ad === 'Jukebox' && !process.env.JUKEBOX_BOT_TOKEN) return console.log('ℹ️ JUKEBOX_BOT_TOKEN yok, yalnızca Jarvis çalışıyor.');
  const env = { ...process.env, ...ek }; delete env[ad === 'Jarvis' ? 'JUKEBOX_BOT_TOKEN' : 'TEBHOS_BOT_TOKEN']; // botlar birbirinin token'ını görmesin
  const t = Date.now(), p = spawn(process.execPath, [new URL(dosya, import.meta.url).pathname], { stdio: 'inherit', env }); acik.set(ad, p);
  p.on('exit', k => { acik.delete(ad); if (kapaniyor) { if (!acik.size) process.exit(0); return; } if (Date.now() - t > 600000) n = 0; const s = Math.min(60, 5 * 2 ** n); console.error(`${ad} kapandı (${k}), ${s} saniye sonra yeniden açılacak.`); setTimeout(() => ac([ad, dosya, ek], n + 1), s * 1000); });
}
botlar.forEach(b => ac(b));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { kapaniyor = true; if (!acik.size) process.exit(0); for (const p of acik.values()) p.kill('SIGTERM'); });
