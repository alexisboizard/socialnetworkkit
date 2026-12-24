import { config } from './config.ts';
import { syncAll } from './inbox.ts';
import { cleanTemp } from './media.ts';
import { cleanExpired } from './oauth.ts';
import { publicationsDone, publishDue, recoverInterrupted } from './posts.ts';
import { app } from './server.ts';

recoverInterrupted();
await cleanTemp();

/** Répète une tâche sans jamais en lancer deux à la fois. */
function every(ms: number, name: string, work: () => unknown) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await work(); } catch (error) { console.error(name, error); } finally { busy = false; }
  };
  void tick();
  return setInterval(tick, ms);
}
const timers = [
  every(10_000, 'Publication programmée', publishDue),
  every(config.syncMinutes * 60_000, 'Synchronisation', syncAll),
  every(3600_000, 'Nettoyage', cleanExpired),
];

const server = app.listen(config.port, () => console.log(`Social Network Kit écoute sur le port ${config.port} (${config.publicUrl})`));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    timers.forEach(clearInterval);
    server.close();
    // Laisse les envois en cours se terminer ; Docker coupe après stop_grace_period.
    await publicationsDone();
    process.exit(0);
  });
}
