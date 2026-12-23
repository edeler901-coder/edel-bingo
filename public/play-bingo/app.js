(() => {
  "use strict";

  const tg = window.Telegram?.WebApp;
  const API = window.location.origin + "/api/play-bingo-engine";
  const $ = id => document.getElementById(id);

  const boardPicker = $("boardPicker");
  const gameRoom = $("gameRoom");
  const gameRoomMain = $("gameRoomMain");
  const additionalPicker = $("additionalBoardPicker");
  const boardChoices = $("boardChoices");
  const additionalChoices = $("additionalBoardChoices");
  const boardPreview = $("boardPreview");
  const additionalPreview = $("additionalBoardPreview");
  const confirmBoardButton = $("confirmBoardButton");
  const confirmAdditionalButton = $("confirmAdditionalBoardButton");

  let state = null;
  const telegramUserId = String(tg?.initDataUnsafe?.user?.id || "unknown");
  const joinedSessionKey = "playBingoJoinedSession:" + telegramUserId;
  function readJoinedSession() {
    try {
      const saved = JSON.parse(localStorage.getItem(joinedSessionKey) || "null");
      return saved && saved.joined && saved.match?.matchId && saved.match.status !== "completed" ? saved : null;
    } catch { return null; }
  }
  function saveJoinedSession(value) {
    if (!value?.joined || !value.match?.matchId) return;
    try { localStorage.setItem(joinedSessionKey, JSON.stringify(value)); } catch {}
  }
  function clearJoinedSession() {
    try { localStorage.removeItem(joinedSessionKey); } catch {}
  }
  let selectedBoardNumber = null;
  let selectedAdditionalBoards = new Set();
  let loading = false;
  let reloadAfterCurrentLoad = false;
  let stateLoadRevision = 0;
  let pollCount = 0;
  const markedByBoard = new Map();
  const autoPlayPreferenceKey = "playBingoAuto:" + telegramUserId;
  let autoPlayEnabled = false;
  try { autoPlayEnabled = localStorage.getItem(autoPlayPreferenceKey) === "on"; } catch {}
  let autoClaimAttemptedKey = null;
  let markedMatchId = null;
  let renderedPlayerCardsKey = null;
  let winnerPopupDismissedMatchId = null;
  let availabilityAbortController = null;
  let availabilityReconnectTimer = null;

  function stopAvailabilityStream() {
    if (availabilityAbortController) availabilityAbortController.abort();
    availabilityAbortController = null;
    if (availabilityReconnectTimer) clearTimeout(availabilityReconnectTimer);
    availabilityReconnectTimer = null;
  }

  async function startAvailabilityStream() {
    if (state?.joined || availabilityAbortController || availabilityReconnectTimer) return;
    const controller = new AbortController();
    availabilityAbortController = controller;
    try {
      const response = await fetch(API + "/availability-stream", {
        headers: { "X-Telegram-Init-Data": tg?.initData || "" },
        signal: controller.signal
      });
      if (!response.ok || !response.body) throw new Error("Availability stream unavailable.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = block.split("\n").find(line => line.startsWith("data:"));
          if (!dataLine) continue;
          try {
            const update = JSON.parse(dataLine.slice(5).trim());
            if (state?.joined) continue;
            state = state || {};
            state.match = update.match || null;
            state.availableBoards = update.availableBoards || [];
            renderMainPicker();
            updateCountdownDisplay();
          } catch (error) {
            console.warn("[Play Bingo availability] invalid update", error);
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) console.warn("[Play Bingo availability] stream disconnected", error.message);
    } finally {
      if (availabilityAbortController === controller) availabilityAbortController = null;
      if (!controller.signal.aborted && !state?.joined) {
        availabilityReconnectTimer = setTimeout(() => {
          availabilityReconnectTimer = null;
          startAvailabilityStream();
        }, 1000);
      }
    }
  }

  function restoreMarksForCurrentMatch() {
    const matchId = state?.match?.matchId;
    if (!state?.joined || !matchId || markedMatchId === matchId) return;

    markedByBoard.clear();
    renderedPlayerCardsKey = null;
    markedMatchId = matchId;
    try {
      const saved = JSON.parse(localStorage.getItem(
        "playBingoMarks:" + telegramUserId + ":" + matchId
      ) || "{}");
      const ownedBoards = new Set((state.playerBoards || []).map(board => Number(board.boardNumber)));
      for (const [boardNumber, values] of Object.entries(saved)) {
        if (!ownedBoards.has(Number(boardNumber)) || !Array.isArray(values)) continue;
        markedByBoard.set(Number(boardNumber), new Set(
          values.map(Number).filter(value => Number.isInteger(value) && value >= 1 && value <= 75)
        ));
      }
    } catch {}
  }

  function persistMarks() {
    if (!markedMatchId) return;
    const saved = Object.fromEntries(
      [...markedByBoard.entries()].map(([boardNumber, values]) => [boardNumber, [...values]])
    );
    try {
      localStorage.setItem(
        "playBingoMarks:" + telegramUserId + ":" + markedMatchId,
        JSON.stringify(saved)
      );
    } catch {}
  }

  if (tg) {
    tg.ready();
    tg.expand();
  }

  async function request(path, options = {}) {
    if (!tg?.initData) throw new Error("Open Play Bingo from the Bingo Champions Telegram bot.");
    const response = await fetch(API + path, {
      ...options,
      headers: {
        ...(options.headers || {}),
        "X-Telegram-Init-Data": tg.initData,
        ...(options.body ? { "Content-Type": "application/json" } : {})
      }
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.success === false) {
      throw new Error(result.error || "The request could not be completed.");
    }
    return result;
  }

  async function loadPreview(number, target, additional = false) {
    try {
      const result = await request("/board/" + Number(number));
      const rows = result.board?.rows;
      if (!Array.isArray(rows)) throw new Error("Cartela unavailable.");
      target.replaceChildren();
      rows.forEach((row, rowIndex) => row.forEach((value, colIndex) => {
        const cell = document.createElement("span");
        cell.className = "board-preview-cell" + (rowIndex === 2 && colIndex === 2 ? " free" : "");
        cell.textContent = value === 0 ? "★" : String(value);
        target.appendChild(cell);
      }));
      if (additional) target.setAttribute("aria-label", "Cartela " + number + " preview");
    } catch (error) {
      target.textContent = error.message;
    }
  }

  function showMessage(message) {
    const note = document.querySelector(".play-bingo-prize-note");
    if (note) note.textContent = message;
  }

  function updateWallet(wallet) {
    if (!wallet) return;
    $("playWalletBalance").textContent =
      Number(wallet.balance || 0).toLocaleString("en-US") + " Br";
    $("playBonusBalance").textContent =
      Number(wallet.bonusBalance || 0).toLocaleString("en-US") + " Br";
    $("additionalWalletBalance").textContent = $("playWalletBalance").textContent;
    $("additionalBonusBalance").textContent = $("playBonusBalance").textContent;
  }

  function setPickerVisible() {
    boardPicker.hidden = false;
    gameRoom.hidden = true;
    additionalPicker.hidden = true;
    gameRoomMain.hidden = false;
    document.querySelector(".app")?.classList.remove("game-active");
  }

  function setRoomVisible() {
    boardPicker.hidden = true;
    gameRoom.hidden = false;
    gameRoomMain.hidden = false;
    additionalPicker.hidden = true;
    document.querySelector(".app")?.classList.add("game-active");
  }

  function getAvailability(number) {
    return state?.availableBoards?.find(item => Number(item.boardNumber) === number)?.available !== false;
  }

  function renderChoices(container, start, end, selected, isTaken, canSelect, className, onSelect) {
    container.replaceChildren();
    for (let number = start; number <= end; number++) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = className;
      button.textContent = String(number);
      const taken = isTaken(number);
      const selectable = !taken && canSelect(number);
      const isSelected = selected instanceof Set ? selected.has(number) : selected === number;
      button.disabled = !selectable;
      if (taken) button.classList.add("taken");
      if (isSelected) button.classList.add("selected");
      button.setAttribute("aria-pressed", isSelected ? "true" : "false");
      button.addEventListener("click", () => {
        if (selectable) onSelect(number);
      });
      container.appendChild(button);
    }
  }

  function getDisplayedPrizePool() {
    const match = state?.match;
    if (!match) return 0;
    if (["playing", "claiming", "completed"].includes(match.status)) {
      return Number(match.prizePool || 0);
    }
    const enteredCartelas = (match.players || []).reduce(
      (total, player) => total + (player.boardNumbers || []).length,
      0
    );
    return enteredCartelas * 8;
  }

  function renderPrizePool() {
    const amount = getDisplayedPrizePool().toLocaleString("en-US") + " Br";
    const pickerPool = $("playPickerPrizePool");
    const roomPool = $("playRoomPrizePool");
    if (pickerPool) pickerPool.textContent = amount;
    if (roomPool) roomPool.textContent = amount;
    const pickerPlayers = $("playPickerPlayerCount");
    if (pickerPlayers) pickerPlayers.textContent = String(state?.match?.playerCount || 0);
    const additionalPlayers = $("additionalPickerPlayerCount");
    const additionalPool = $("additionalPickerPrizePool");
    if (additionalPlayers) additionalPlayers.textContent = String(state?.match?.playerCount || 0);
    if (additionalPool) additionalPool.textContent = amount;
  }

  function renderMainPicker() {
    renderPrizePool();
    const busy = ["playing", "claiming", "completed"].includes(state?.match?.status);
    const availableFunds = Number(state?.wallet?.balance || 0) + Number(state?.wallet?.bonusBalance || 0);
    const canAffordFirst = availableFunds >= 10;
    renderChoices(
      boardChoices,
      1,
      150,
      selectedBoardNumber,
      number => !getAvailability(number),
      number => !busy && canAffordFirst,
      "board-choice",
      number => {
        selectedBoardNumber = number;
        confirmBoardButton.disabled = false;
        renderMainPicker();
        loadPreview(number, boardPreview);
      }
    );
    confirmBoardButton.disabled = !selectedBoardNumber || busy || !canAffordFirst || !getAvailability(selectedBoardNumber);
    if (!canAffordFirst && !state?.joined) {
      showMessage("Insufficient balance. You need at least 10 Br before selecting a cartela.");
    } else if (busy && !state?.joined) {
      showMessage("A match is already running. Please wait for the next match.");
    }
  }

  function ballLetter(number) {
    if (number <= 15) return "B";
    if (number <= 30) return "I";
    if (number <= 45) return "N";
    if (number <= 60) return "G";
    return "O";
  }

  function renderCalledNumbers(calledNumbers) {
    const calls = (calledNumbers || []).map(Number);
    const called = new Set(calls);
    const latestCall = calls[calls.length - 1];
    const container = $("calledNumbersBoard");
    container.replaceChildren();
    for (let number = 1; number <= 75; number++) {
      const cell = document.createElement("span");
      cell.className = "called-number" + (called.has(number) ? " called" : "") + (number === latestCall ? " current" : "");
      cell.textContent = String(number);
      container.appendChild(cell);
    }
  }

  function renderRecentCalls(calledNumbers) {
    const container = document.querySelector(".recent-calls");
    if (!container) return;
    container.replaceChildren();
    (calledNumbers || []).slice(-5).reverse().forEach(number => {
      const ball = document.createElement("span");
      ball.className = "recent-call recent-" + ballLetter(Number(number)).toLowerCase();
      ball.textContent = ballLetter(Number(number)) + number;
      container.appendChild(ball);
    });
  }

  function renderPlayerCards(boards, calledNumbers, canMark, canClaim) {
    const container = $("playerCardsContainer");
    const cardsKey = JSON.stringify({
      matchId: state?.match?.matchId || null,
      canMark,
      canClaim,
      canRemoveBoards: canAddBoards() && (boards || []).length > 1,
      boards: (boards || []).map(board => [board.boardNumber, board.rows])
    });
    const hasMultipleCartelas = (boards || []).length > 1;
    container.classList.toggle("has-multiple-cartelas", hasMultipleCartelas);
    $("liveGameScreen").classList.toggle("has-multiple-cartelas", hasMultipleCartelas);
    if (cardsKey === renderedPlayerCardsKey) return;
    renderedPlayerCardsKey = cardsKey;
    container.replaceChildren();
    const called = new Set((calledNumbers || []).map(Number));

    (boards || []).forEach(board => {
      const area = document.createElement("section");
      area.className = "player-card-area";
      area.dataset.boardNumber = String(board.boardNumber);
      const canRemoveThisBoard = Number(board.boardNumber) >= 151 &&
        Number(board.boardNumber) <= 300 && (boards || []).length > 1 && canAddBoards();
      if (canRemoveThisBoard) {
        area.classList.add("has-removable-board");
        const removeButton = document.createElement("button");
        removeButton.type = "button";
        removeButton.className = "cartela-remove-button";
        removeButton.textContent = "×";
        removeButton.dataset.boardNumber = String(board.boardNumber);
        removeButton.setAttribute("aria-label", "Remove cartela " + board.boardNumber);
        area.appendChild(removeButton);
      }

      const letters = document.createElement("div");
      letters.className = "bingo-letters player-letters";
      ["B", "I", "N", "G", "O"].forEach(letter => {
        const span = document.createElement("span");
        span.textContent = letter;
        letters.appendChild(span);
      });
      area.appendChild(letters);

      const grid = document.createElement("div");
      grid.className = "player-card-grid";
      const marked = markedByBoard.get(Number(board.boardNumber)) || new Set();

      board.rows.forEach((row, rowIndex) => row.forEach((value, colIndex) => {
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = "player-cell";
        const free = rowIndex === 2 && colIndex === 2;
        if (free) {
          cell.classList.add("free", "marked");
          cell.textContent = "★";
          cell.disabled = true;
        } else {
          cell.textContent = String(value);
          if (marked.has(Number(value))) cell.classList.add("marked");
          cell.disabled = !canMark;
          cell.addEventListener("click", () => {
            const number = Number(value);
            const current = markedByBoard.get(Number(board.boardNumber)) || new Set();
            const shouldMark = !current.has(number);

            // A manual mark belongs to the player, not to one individual cartela.
            // Apply the same mark state to every owned cartela containing this number.
            (boards || []).forEach(ownedBoard => {
              const hasNumber = (ownedBoard.rows || []).some(row =>
                (row || []).some(boardValue => Number(boardValue) === number)
              );
              if (!hasNumber) return;

              const boardNumber = Number(ownedBoard.boardNumber);
              const next = markedByBoard.get(boardNumber) || new Set();
              if (shouldMark) next.add(number);
              else next.delete(number);
              markedByBoard.set(boardNumber, next);
            });

            container.querySelectorAll(".player-card-area").forEach(cardArea => {
              cardArea.querySelectorAll(".player-cell").forEach(boardCell => {
                if (Number(boardCell.textContent) === number) {
                  boardCell.classList.toggle("marked", shouldMark);
                }
              });
            });
            persistMarks();
          });
        }
        grid.appendChild(cell);
      }));
      area.appendChild(grid);

      const caption = document.createElement("p");
      caption.className = "player-board-caption";
      caption.textContent = "Cartela ";
      const number = document.createElement("strong");
      number.textContent = String(board.boardNumber);
      caption.appendChild(number);
      area.appendChild(caption);

      if ((boards || []).length >= 1) {
        const cartelaBingoButton = document.createElement("button");
        cartelaBingoButton.type = "button";
        cartelaBingoButton.className = "cartela-bingo-button";
        cartelaBingoButton.textContent = "BINGO · " + board.boardNumber;
        cartelaBingoButton.dataset.boardNumber = String(board.boardNumber);
        cartelaBingoButton.disabled = !canClaim;
        area.appendChild(cartelaBingoButton);
      }
      container.appendChild(area);
    });
  }

  function updateAutoPlayButton() {
    const button = $("playBingoAutoToggle");
    if (!button) return;
    button.textContent = autoPlayEnabled ? "AUTO: ON" : "AUTO: OFF";
    button.setAttribute("aria-pressed", autoPlayEnabled ? "true" : "false");
    button.classList.toggle("is-on", autoPlayEnabled);
  }

  function hasClientWinningPattern(board, calledNumbers) {
    const rows = board?.rows;
    if (!Array.isArray(rows) || rows.length !== 5) return false;
    const called = new Set((calledNumbers || []).map(Number));
    const marked = value => Number(value) === 0 || called.has(Number(value));
    const lines = [];
    for (let row = 0; row < 5; row++) lines.push(rows[row] || []);
    for (let col = 0; col < 5; col++) {
      lines.push(Array.from({ length: 5 }, (_, row) => rows[row]?.[col]));
    }
    lines.push(
      Array.from({ length: 5 }, (_, index) => rows[index]?.[index]),
      Array.from({ length: 5 }, (_, index) => rows[index]?.[4 - index]),
      [rows[0]?.[0], rows[0]?.[4], rows[4]?.[0], rows[4]?.[4]]
    );
    return lines.some(line => (line.length === 5 || line.length === 4) && line.every(marked));
  }

  function processAutoPlay(boards, calledNumbers) {
    if (!autoPlayEnabled || !state?.joined || state.match?.status !== "playing") return;
    const called = new Set((calledNumbers || []).map(Number));
    let marksChanged = false;
    for (const board of boards) {
      const boardNumber = Number(board.boardNumber);
      const marked = markedByBoard.get(boardNumber) || new Set();
      for (const row of board.rows || []) {
        for (const value of row || []) {
          const number = Number(value);
          if (number > 0 && called.has(number) && !marked.has(number)) {
            marked.add(number);
            marksChanged = true;
          }
        }
      }
      markedByBoard.set(boardNumber, marked);
    }
    if (marksChanged) {
      persistMarks();
      document.querySelectorAll(".player-card-area").forEach(area => {
        const board = boards.find(item => Number(item.boardNumber) === Number(area.dataset.boardNumber));
        if (!board) return;
        const marked = markedByBoard.get(Number(board.boardNumber)) || new Set();
        area.querySelectorAll(".player-cell").forEach(cell => {
          cell.classList.toggle("marked", marked.has(Number(cell.textContent)) || cell.classList.contains("free"));
        });
      });
    }

    const matchId = String(state.match.matchId || "");
    for (const board of boards) {
      if (!hasClientWinningPattern(board, calledNumbers)) continue;
      const attemptKey = matchId + ":" + Number(board.boardNumber);
      if (autoClaimAttemptedKey === attemptKey || claimInFlight) continue;
      autoClaimAttemptedKey = attemptKey;
      console.info("[Play Bingo auto] winning pattern detected", { boardNumber: Number(board.boardNumber) });
      void claimBingo(board.boardNumber);
      break;
    }
  }

  function canAddBoards() {
    if (!state?.match) return false;
    if (state.match.status === "waiting") return true;
    return state.match.status === "countdown" &&
      Number(state.match.countdownEndsAt || 0) > Date.now();
  }

  function getDisplayMatchId(matchId) {
    if (!matchId) return "—";
    const value = String(matchId);
    let hash = 0;
    for (let i = 0; i < value.length; i++) {
      hash = (hash * 31 + value.charCodeAt(i)) % 90000;
    }
    return String(10000 + hash);
  }

  function renderWinnerPopup(winners, matchData = state?.match) {
    const popup = $("winnerPopup");
    const message = $("winnerPopupMessage");
    if (!popup || !message) return;
    const matchId = matchData?.matchId || null;
    const continueButton = $("winnerPopupClose");
    if (continueButton) continueButton.disabled = false;
    if (!matchId || !winners.length || winnerPopupDismissedMatchId === matchId) {
      popup.hidden = true;
      return;
    }

    // Match the settlement service: de-duplicate winners by Telegram ID,
    // split the pool evenly to cents, and give any rounding remainder to
    // the first winner.
    const payoutWinners = [...new Map(
      winners.filter(item => item?.telegramId != null)
        .map(item => [String(item.telegramId), item])
    ).values()];
    const currentWinnerIndex = payoutWinners.findIndex(item =>
      String(item.telegramId) === telegramUserId
    );
    const winnerIndex = currentWinnerIndex >= 0 ? currentWinnerIndex : 0;
    const winner = payoutWinners[winnerIndex] || winners[0];
    const currentWinner = currentWinnerIndex >= 0 ? winner : null;
    const rows = Array.isArray(winner.card) ? winner.card : [];
    const called = new Set((matchData?.calledNumbers || []).map(Number));
    const winningCells = new Set();
    const markedAt = (row, col) => {
      const number = Number(rows[row]?.[col] ?? 0);
      return number === 0 || called.has(number);
    };

    for (let row = 0; row < 5; row++) {
      if (Array.from({length: 5}, (_, col) => markedAt(row, col)).every(Boolean)) {
        for (let col = 0; col < 5; col++) winningCells.add(row * 5 + col);
      }
    }
    for (let col = 0; col < 5; col++) {
      if (Array.from({length: 5}, (_, row) => markedAt(row, col)).every(Boolean)) {
        for (let row = 0; row < 5; row++) winningCells.add(row * 5 + col);
      }
    }
    if (Array.from({length: 5}, (_, i) => markedAt(i, i)).every(Boolean)) {
      for (let i = 0; i < 5; i++) winningCells.add(i * 5 + i);
    }
    if (Array.from({length: 5}, (_, i) => markedAt(i, 4 - i)).every(Boolean)) {
      for (let i = 0; i < 5; i++) winningCells.add(i * 5 + 4 - i);
    }
    if ([0, 4, 20, 24].every(index => markedAt(Math.floor(index / 5), index % 5))) {
      [0, 4, 20, 24].forEach(index => winningCells.add(index));
    }

    $("winnerPopupTitle").textContent = currentWinner ? "YOU WON!" : "MATCH WINNER";
    message.replaceChildren();
    winners.forEach(item => {
      const tile = document.createElement("div");
      tile.className = "winner-popup-winner-tile";
      tile.textContent = (item.displayName || item.username || "Player") +
        (item.phoneLast4 ? " · •••• " + item.phoneLast4 : "") +
        " · Cartela " + item.boardNumber;
      message.appendChild(tile);
    });
    $("winnerPopupBoardLabel").textContent = "WINNING BOARD #" + winner.boardNumber;
    const grid = $("winnerPopupGrid");
    grid.replaceChildren();
    $("winnerPopupLetters").replaceChildren();
    ["B", "I", "N", "G", "O"].forEach(letter => {
      const heading = document.createElement("span");
      heading.className = "winner-popup-letter";
      heading.textContent = letter;
      $("winnerPopupLetters").appendChild(heading);
    });
    rows.forEach((row, rowIndex) => row.forEach((value, colIndex) => {
      const index = rowIndex * 5 + colIndex;
      const cell = document.createElement("div");
      const number = Number(value);
      cell.className = "winner-popup-cell";
      if (number === 0 || called.has(number)) cell.classList.add("is-marked");
      if (winningCells.has(index)) cell.classList.add("is-winning-line");
      cell.textContent = number === 0 ? "★" : String(number);
      grid.appendChild(cell);
    }));
    let amountBox = $("winnerPopupAmount");
    if (!amountBox) {
      amountBox = document.createElement("div");
      amountBox.id = "winnerPopupAmount";
      amountBox.className = "winner-popup-amount";
      amountBox.innerHTML = '<span>WINNING AMOUNT</span><strong></strong>';
      const closeButton = $("winnerPopupClose");
      if (closeButton?.parentNode) closeButton.parentNode.insertBefore(amountBox, closeButton.nextSibling);
    }
    const amountValue = amountBox.querySelector("strong");
    if (amountValue) {
      const pool = Math.max(0, Number(matchData?.prizePool || 0));
      const winnerCount = payoutWinners.length;
      const baseShare = winnerCount
        ? Math.floor((pool / winnerCount) * 100) / 100
        : 0;
      const remainder = Number((pool - baseShare * winnerCount).toFixed(2));
      const individualAmount = Number((baseShare + (winnerIndex === 0 ? remainder : 0)).toFixed(2));
      amountValue.textContent = individualAmount.toLocaleString("en-US") + " Br";
    }
    popup.hidden = false;
  }

  function renderRoom() {
    if (!state?.match) return setPickerVisible();
    renderPrizePool();
    setRoomVisible();


    const matchIdDisplay = document.getElementById("playBingoDisplayMatchId");
    if (matchIdDisplay) matchIdDisplay.textContent = getDisplayMatchId(state.match.matchId);
    const info = document.querySelectorAll(".game-info-bar > div strong");
    if (info[1]) info[1].textContent = String(state.match.playerCount || 0);
    if (info[2]) info[2].textContent = state.match.status === "countdown"
      ? countdownText(state.match.countdownEndsAt)
      : state.match.status === "playing" ? "Playing"
      : (state.match.status === "completed" || state.match.status === "claiming") ? "Finished" : "Waiting";
    if (info[3]) info[3].textContent = String(state.match.calledNumbers?.length || 0);
    if (info[4]) info[4].textContent = getDisplayedPrizePool().toLocaleString("en-US") + " Br";

    const current = Number(state.match.currentCall || 0);
    const currentCall = document.querySelector(".current-call-panel strong");
    if (currentCall) currentCall.textContent = current ? ballLetter(current) + current : "—";

    restoreMarksForCurrentMatch();
    renderCalledNumbers(state.match.calledNumbers || []);
    renderRecentCalls(state.match.calledNumbers || []);
    renderPlayerCards(
      state.playerBoards || [],
      state.match.calledNumbers || [],
      state.match.status === "playing",
      state.match.status === "playing" || state.match.status === "claiming"
    );
    updateAutoPlayButton();
    if (autoPlayEnabled && state.match.status === "playing") {
      processAutoPlay(state.playerBoards || [], state.match.calledNumbers || []);
    }

    const bingoButton = $("bingoBtn");
    bingoButton.hidden = true;
    const winners = state.match.winners || (state.match.winner ? [state.match.winner] : []);
    const alreadyClaimed = winners.some(winner => String(winner.telegramId) === telegramUserId);
    renderWinnerPopup(winners);
    const claimWindowOpen = state.match.status === "claiming" &&
      Number(state.match.resetAt || 0) > Date.now() && winners.length > 0;
    bingoButton.disabled = state.match.status !== "playing" && !(claimWindowOpen && !alreadyClaimed);
    bingoButton.textContent = state.match.status === "completed"
      ? claimWindowOpen && !alreadyClaimed ? "CLAIM BINGO" : "MATCH FINISHED"
      : state.match.status === "countdown" ? "STARTING SOON"
      : state.match.status === "waiting" ? "WAITING FOR PLAYER" : "BINGO!";

    if (winners.length) {
      const winnerText = winners.map(winner =>
        winner.displayName + " (cartela " + winner.boardNumber + ")"
      ).join(" and ");
      showMessage(winnerText + (winners.length === 1 ? " won." : " are winners."));
    }
    $("refreshGameBtn").disabled = false;
    $("addBoardButton").hidden = !canAddBoards() || (state.playerBoards || []).length >= 10;
    $("addBoardButton").disabled = !canAddBoards() || (state.playerBoards || []).length >= 10;
    if (!canAddBoards() && !additionalPicker.hidden) {
      additionalPicker.hidden = true;
      gameRoomMain.hidden = false;
    }
    updateCountdownDisplay();
  }

  function countdownText(targetAt) {
    if (!targetAt) return "—";
    const seconds = Math.max(0, Math.ceil((Number(targetAt) - Date.now()) / 1000));
    return seconds + "s";
  }

  function updateCountdownDisplay() {
    const match = state?.match;
    const pickerCountdown = $("playPickerCountdown");
    if (pickerCountdown) {
      if (!match) pickerCountdown.textContent = "—";
      else if (match.status === "countdown") pickerCountdown.textContent = countdownText(match.countdownEndsAt);
      else if (match.status === "waiting") pickerCountdown.textContent = "WAITING";
      else if (match.status === "playing") pickerCountdown.textContent = "LIVE";
      else pickerCountdown.textContent = "ENDED";
    }
    const additionalCountdown = $("additionalPickerCountdown");
    if (additionalCountdown) additionalCountdown.textContent = pickerCountdown?.textContent || "—";

    if (match?.status === "countdown") {
      const info = document.querySelectorAll(".game-info-bar > div strong");
      if (info[2]) info[2].textContent = countdownText(match.countdownEndsAt);
    }
    if (!match) return;
    const canAdd = canAddBoards() && (state.playerBoards || []).length < 10;
    $("addBoardButton").hidden = !canAdd;
    $("addBoardButton").disabled = !canAdd;
    if (!canAdd && !additionalPicker.hidden) {
      additionalPicker.hidden = true;
      gameRoomMain.hidden = false;
    }
  }

  async function loadState() {
    if (loading) {
      reloadAfterCurrentLoad = true;
      return;
    }
    loading = true;
    const requestRevision = stateLoadRevision;
    try {
      const serverState = await request("/state");
      if (requestRevision !== stateLoadRevision) return;
      if (serverState.joined && serverState.match) {
        state = serverState;
        saveJoinedSession(state);
        updateWallet(state.wallet);
        stopAvailabilityStream();
        if (!additionalPicker.hidden && canAddBoards()) {
          renderAdditionalChoices();
        } else {
          renderRoom();
        }
      } else {
        if (serverState.forfeited) clearJoinedSession();
        const savedSession = (serverState.forfeited || serverState.pendingWinnerResult)
          ? null
          : readJoinedSession();
        if (savedSession) {
          state = savedSession;
          stopAvailabilityStream();
          renderRoom();
          showMessage("Reconnecting to your game room… Your cartela is being protected.");
        } else {
          state = serverState;
          updateWallet(state.wallet);
          setPickerVisible();
          renderMainPicker();
          if (state.pendingWinnerResult) {
            const result = state.pendingWinnerResult;
            renderWinnerPopup(result.winners || [], result);
          } else {
            renderWinnerPopup([]);
          }
          startAvailabilityStream();
        }
      }
    } catch (error) {
      if (requestRevision !== stateLoadRevision) return;
      showMessage(error.message);
      if (state?.joined) {
        renderRoom();
        showMessage("Connection interrupted. Your game room will remain open while we reconnect.");
      } else {
        const savedSession = readJoinedSession();
        if (savedSession) {
          state = savedSession;
          stopAvailabilityStream();
          renderRoom();
          showMessage("Connection interrupted. Reconnecting to your game room…");
        } else {
          setPickerVisible();
        }
      }
    } finally {
      loading = false;
      if (reloadAfterCurrentLoad) {
        reloadAfterCurrentLoad = false;
        void loadState();
      }
    }
  }

  async function confirmJoin() {
    if (!selectedBoardNumber || confirmBoardButton.disabled) return;
    confirmBoardButton.disabled = true;
    try {
      state = await request("/join", {
        method: "POST",
        body: JSON.stringify({ boardNumbers: [selectedBoardNumber] })
      });
      saveJoinedSession(state);
      stopAvailabilityStream();
      updateWallet(state.wallet);
      renderRoom();
    } catch (error) {
      showMessage(error.message);
      await loadState();
    }
  }

  function renderAdditionalChoices() {
    renderPrizePool();
    renderChoices(
      additionalChoices,
      151,
      300,
      selectedAdditionalBoards,
      number => !getAvailability(number),
      number => {
        const heldCount = (state.playerBoards || []).length;
        const selectedCount = selectedAdditionalBoards.size;
        if (selectedAdditionalBoards.has(number)) return true;
        return heldCount + selectedCount < 10 &&
          (Number(state?.wallet?.balance || 0) + Number(state?.wallet?.bonusBalance || 0)) >=
            10 * (heldCount + selectedCount + 1);
      },
      "additional-board-choice",
      number => {
        if (selectedAdditionalBoards.has(number)) selectedAdditionalBoards.delete(number);
        else selectedAdditionalBoards.add(number);
        confirmAdditionalButton.disabled = selectedAdditionalBoards.size === 0;
        renderAdditionalChoices();
        loadPreview(number, additionalPreview, true);
      }
    );
  }

  function openAdditionalPicker() {
    if (!state?.joined) return;
    if (!canAddBoards()) {
      showMessage("The game has started. Cartelas are locked until it finishes.");
      return;
    }
    const funds = Number(state?.wallet?.balance || 0) + Number(state?.wallet?.bonusBalance || 0);
    if (funds < 10 * ((state.playerBoards || []).length + 1)) {
      showMessage("Insufficient balance for another 10 Br cartela.");
      return;
    }
    gameRoomMain.hidden = true;
    additionalPicker.hidden = false;
    selectedAdditionalBoards = new Set();
    confirmAdditionalButton.disabled = true;
    additionalPreview.textContent = "Select a board to preview it";
    renderAdditionalChoices();
  }

  async function confirmAdditionalBoard() {
    const boardNumbers = [...selectedAdditionalBoards].sort((a, b) => a - b);
    if (!boardNumbers.length || confirmAdditionalButton.disabled) return;
    if (!canAddBoards()) {
      showMessage("The game has started. Cartelas are locked until it finishes.");
      await loadState();
      return;
    }
    confirmAdditionalButton.disabled = true;
    try {
      const result = await request("/add-board", {
        method: "POST",
        body: JSON.stringify({ boardNumbers })
      });
      state = result;
      saveJoinedSession(state);
      updateWallet(state.wallet);
      renderRoom();
      const added = (result.addedBoardNumbers || []).join(", ");
      const skipped = (result.skippedBoardNumbers || []).join(", ");
      if (skipped) {
        showMessage("Added cartelas " + added + ". Skipped already-reserved cartelas: " + skipped + ".");
      }
    } catch (error) {
      additionalPreview.textContent = error.message;
      confirmAdditionalButton.disabled = false;
    }
  }

  let claimInFlight = false;

  function setClaimStatus(message, status = "info") {
    const note = $("claimStatus");
    if (!note) return;
    note.hidden = false;
    note.textContent = message;
    note.dataset.status = status;
  }

  function clearClaimStatus() {
    const note = $("claimStatus");
    if (!note) return;
    note.hidden = true;
    note.textContent = "";
    delete note.dataset.status;
  }

  function createClaimId() {
    return "pbclaim-" + Date.now().toString(36) + "-" +
      Math.random().toString(36).slice(2, 10);
  }

  async function claimBingo(boardNumber) {
    const number = Number(boardNumber);
    if (!Number.isInteger(number) || number < 1 || number > 300) {
      setClaimStatus("BINGO could not be sent: invalid cartela number.", "error");
      return;
    }
    if (claimInFlight) {
      setClaimStatus("Your BINGO claim is already being sent. Please wait.", "pending");
      return;
    }

    claimInFlight = true;
    const claimId = createClaimId();
    const buttons = [...document.querySelectorAll(".cartela-bingo-button")];
    buttons.forEach(button => { button.disabled = true; });
    setClaimStatus("Sending BINGO claim for cartela " + number + "…", "pending");
    console.info("[Play Bingo claim] button tapped", { claimId, boardNumber: number });

    try {
      const result = await request("/claim", {
        method: "POST",
        headers: { "X-Play-Bingo-Claim-Id": claimId },
        body: JSON.stringify({ boardNumber: number })
      });

      if (!result?.winner) {
        throw new Error("The server response did not contain a confirmed winner.");
      }

      const winner = result.winner;
      clearClaimStatus();
      console.info("[Play Bingo claim] accepted", { claimId, boardNumber: number });

      try {
        await loadState();
      } catch (refreshError) {
        console.warn("[Play Bingo claim] state refresh failed after accepted claim", {
          claimId, message: refreshError.message
        });
      }
    } catch (error) {
      console.error("[Play Bingo claim] failed", { claimId, boardNumber: number, message: error.message });
      clearClaimStatus();
      try {
        await loadState();
      } catch (refreshError) {
        console.warn("[Play Bingo claim] state refresh failed after rejected claim", {
          claimId, message: refreshError.message
        });
      }
    } finally {
      claimInFlight = false;
      if (state?.match?.status === "playing" || state?.match?.status === "claiming") {
        buttons.forEach(button => { button.disabled = false; });
      }
    }
  }

  async function leaveGame() {
    try {
      await request("/leave", { method: "POST", body: "{}" });
      clearJoinedSession();
      state = null;
      markedByBoard.clear();
      if (markedMatchId) {
        try {
          localStorage.removeItem(
            "playBingoMarks:" + telegramUserId + ":" + markedMatchId
          );
        } catch {}
      }
      markedMatchId = null;
      renderedPlayerCardsKey = null;
      selectedBoardNumber = null;
      boardPreview.innerHTML = '<div class="selection-preview-empty">Select a board to preview it</div>';
      setPickerVisible();
      await loadState();
    } catch (error) {
      showMessage(error.message);
    }
  }

  confirmBoardButton.addEventListener("click", confirmJoin);
  $("refreshBoardButton").addEventListener("click", loadState);
  $("refreshGameBtn").addEventListener("click", loadState);
  $("playerCardsContainer").addEventListener("click", async event => {
    const removeButton = event.target.closest(".cartela-remove-button");
    if (removeButton) {
      if (removeButton.disabled) return;
      const boardNumber = Number(removeButton.dataset.boardNumber);
      removeButton.disabled = true;
      try {
        state = await request("/remove-board", {
          method: "POST",
          body: JSON.stringify({ boardNumber })
        });
        markedByBoard.delete(boardNumber);
        persistMarks();
        saveJoinedSession(state);
        updateWallet(state.wallet);
        renderedPlayerCardsKey = null;
        renderRoom();
        showMessage("Cartela " + boardNumber + " removed. Your other cartelas remain reserved.");
      } catch (error) {
        removeButton.disabled = false;
        showMessage(error.message);
        await loadState();
      }
      return;
    }
    const button = event.target.closest(".cartela-bingo-button");
    if (!button || button.disabled) return;
    claimBingo(button.dataset.boardNumber);
  });
  $("playBingoAutoToggle")?.addEventListener("click", () => {
    autoPlayEnabled = !autoPlayEnabled;
    try {
      localStorage.setItem(autoPlayPreferenceKey, autoPlayEnabled ? "on" : "off");
    } catch {}
    updateAutoPlayButton();
    if (autoPlayEnabled && state?.match?.status === "playing") {
      processAutoPlay(state.playerBoards || [], state.match.calledNumbers || []);
    }
  });
  $("leaveGameBtn").addEventListener("click", leaveGame);
  async function continueAfterWinner() {
    const button = $("winnerPopupClose");
    if (button) button.disabled = true;
    try {
      await request("/continue", { method: "POST", body: "{}" });
      stateLoadRevision += 1;
      winnerPopupDismissedMatchId = state?.pendingWinnerResult?.matchId || state?.match?.matchId || null;
      $("winnerPopup").hidden = true;
      clearJoinedSession();
      state = null;
      markedByBoard.clear();
      markedMatchId = null;
      renderedPlayerCardsKey = null;
      selectedBoardNumber = null;
      stopAvailabilityStream();
      setPickerVisible();
      await loadState();
    } catch (error) {
      showMessage(error.message);
    } finally {
      if (button) button.disabled = false;
    }
  }

  $("winnerPopupClose")?.addEventListener("click", continueAfterWinner);
  $("addBoardButton").addEventListener("click", openAdditionalPicker);
  confirmAdditionalButton.addEventListener("click", confirmAdditionalBoard);
  $("cancelAdditionalBoardButton").addEventListener("click", () => {
    additionalPicker.hidden = true;
    gameRoomMain.hidden = false;
    renderRoom();
  });

  loadState();

  // One light refresh loop; the server owns the countdown and number-calling timer.
  setInterval(() => {
    updateCountdownDisplay();
    if (state?.joined) {
      pollCount += 1;
      if (pollCount % 2 === 0) loadState();
    }
  }, 1000);
})();
