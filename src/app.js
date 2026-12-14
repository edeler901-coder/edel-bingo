require("dotenv").config();

const express = require("express");
const path = require("path");
const { router: playBingoRouter } = require("./routes/playBingoRoutes");

const app = express();

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "../public"), {
  setHeaders(res, filePath) {
    if (filePath.endsWith(".html") || filePath.endsWith(path.join("play-bingo", "app.js"))) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
    }
  }
}));

app.get("/playbingo.html", (req, res) => {
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

app.get("/api/health", (req, res) => {
  res.json({ status: "online", app: "Edel Bingo - Play Bingo" });
});

app.use("/api/play-bingo-engine", playBingoRouter);

module.exports = app;
