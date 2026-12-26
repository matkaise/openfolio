/** Runs once when the server starts. */
export async function register() {
    if (process.env.NEXT_RUNTIME !== 'nodejs' || !process.env.OPENFOLIO_DB) return;
    const [{ getProjectDb }, { scheduleMarketRefresh }] = await Promise.all([import('./server/projectDb'), import('./server/marketRefresh')]);
    const db = getProjectDb(); // opens the database now, so a broken one fails the start and not the first request
    if (db) scheduleMarketRefresh(db);
}
