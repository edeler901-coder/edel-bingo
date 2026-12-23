
const crypto = require("crypto");
const { db } = require("../config/firebase");

function verifyTelegramInitData(initData) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;

  if (!botToken || !initData || typeof initData !== "string") {
    return null;
  }

  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");

    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
      return null;
    }

    params.delete("hash");

    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");

    const secretKey = crypto
      .createHmac("sha256", "WebAppData")
      .update(botToken)
      .digest();

    const calculatedHash = crypto
      .createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    const received = Buffer.from(receivedHash, "hex");
    const calculated = Buffer.from(calculatedHash, "hex");

    if (
      received.length !== calculated.length ||
      !crypto.timingSafeEqual(received, calculated)
    ) {
      return null;
    }

    const authDate = Number(params.get("auth_date"));

    if (
      !Number.isFinite(authDate) ||
      authDate > Math.floor(Date.now() / 1000) + 30 ||
      Math.floor(Date.now() / 1000) - authDate > 86400
    ) {
      return null;
    }

    const userData = params.get("user");

    if (!userData) return null;

    const user = JSON.parse(userData);

    if (!user.id) return null;

    return user;
  } catch (error) {
    return null;
  }
}

// Only these fields of players/{id} are used after authentication (identity
// check, display name, wallet balances). The full record also stores every past
// Play Bingo payment and payout, so it is read field-by-field instead of whole.
const PLAYER_ACCOUNT_FIELDS = [
  "phoneVerified",
  "phoneNumber",
  "displayName",
  "firstName",
  "username",
  "balance",
  "bonusBalance"
];

async function readPlayerAccount(playerId) {
  const base = "players/" + String(playerId) + "/";
  const snapshots = await Promise.all(
    PLAYER_ACCOUNT_FIELDS.map(field => db.ref(base + field).once("value"))
  );
  const account = {};
  let found = false;
  PLAYER_ACCOUNT_FIELDS.forEach((field, index) => {
    const value = snapshots[index].val();
    if (value !== null && value !== undefined) {
      account[field] = value;
      found = true;
    }
  });
  return found ? account : null;
}

async function requireTelegramAuth(req, res, next) {
  const initData = req.headers["x-telegram-init-data"];
  const user = verifyTelegramInitData(initData);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authentication failed"
    });
  }

  try {
    const player = await readPlayerAccount(user.id);

    if (!player || player.phoneVerified !== true || !player.phoneNumber) {
      return res.status(403).json({
        error: "Phone verification is required before using Bingo Champions."
      });
    }

    req.telegramUser = user;
    req.playerAccount = player;
    next();
  } catch (error) {
    console.error("Phone verification lookup failed:", error);
    return res.status(503).json({
      error: "Unable to verify your player account. Please try again."
    });
  }
}

module.exports = {
  verifyTelegramInitData,
  requireTelegramAuth,
  readPlayerAccount,
  PLAYER_ACCOUNT_FIELDS
};
