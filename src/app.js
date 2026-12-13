require("dotenv").config();

const express = require("express");
const path = require("path");
const { router: playBingoRouter } = require("./routes/playBingoRoutes");

const app = express();

app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "../public")));

app.get("/api/health", (req, res) => {
  res.json({ status: "online", app: "Edel Bingo - Play Bingo" });
});

app.use("/api/play-bingo-engine", playBingoRouter);

module.exports = app;
