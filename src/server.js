require("dotenv").config();

const app = require("./app");
const { startPlayBingoCache } = require("./services/playBingoCache");
const PORT = Number(process.env.PORT || 3000);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

const server = app.listen(PORT, () => {
  console.log("Edel Bingo Play Bingo web service listening on port " + PORT);
  startPlayBingoCache();
  require("./workers/playBingoController");
});

function shutdown(signal) {
  console.log(signal + " received; closing Play Bingo web service.");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
