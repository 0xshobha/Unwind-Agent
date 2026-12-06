// Vercel entry: the compiled Express API in free mode.
// Vercel's filesystem is read-only except /tmp, so the SQLite ledger lives there
// and is reset whenever the function instance is recycled.
process.env.CLADE_LEDGER_PATH ??= "/tmp/clade-ledger.sqlite";

let service;

module.exports = async function handler(request, response) {
  service ??= import("./vercel-api/app.js").then(({ createCladeService }) => createCladeService(process.env));
  const { app } = await service;
  return app(request, response);
};
