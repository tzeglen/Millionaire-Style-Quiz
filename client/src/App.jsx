import { useEffect, useMemo, useRef, useState } from "react";
import displayBg from "./images/oracle-redbull.png";
import christmasTree from "./images/christmas-tree.jpg";
import christmasVillage from "./images/christmas-village.jpg";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const DISPLAY_BACKGROUNDS = [
  { id: "christmas-tree", label: "Christmas tree", image: christmasTree },
  { id: "christmas-village", label: "Christmas village", image: christmasVillage },
  { id: "oracle-redbull", label: "Oracle Red Bull", image: displayBg },
];

const createBlankQuestion = () => ({
  prompt: "",
  options: ["", "", "", ""],
  timeForAnswer: "",
  correctIndex: 0,
});

const fetchJson = async (url, options) => {
  const response = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event("quiz-host-auth-required"));
    const error = new Error(data?.message || "Request failed");
    error.data = data;
    throw error;
  }
  return data;
};

function HostDrawer({ id, title, dialogRef, triggerRef, status, children }) {
  return (
    <dialog
      ref={dialogRef}
      id={id}
      className="host-drawer"
      aria-labelledby={`${id}-title`}
      onClose={() => triggerRef.current?.focus()}
    >
      <header className="host-drawer-header">
        <div className="host-drawer-heading">
          <h2 id={`${id}-title`}>{title}</h2>
          <button className="secondary" type="button" onClick={() => dialogRef.current.close()}>
            Close
          </button>
        </div>
        <p className="status" role="status">{status}</p>
      </header>
      <div className="host-drawer-body">{children}</div>
    </dialog>
  );
}

function App() {
  const isHost =
    typeof window !== "undefined" && window.location.pathname.startsWith("/host");
  const isDisplay =
    typeof window !== "undefined" && window.location.pathname.startsWith("/display");
  const [nickname, setNickname] = useState(
    localStorage.getItem("quiz_nickname") || ""
  );
  const [playerId, setPlayerId] = useState(
    localStorage.getItem("quiz_nickname")?.trim()
      ? localStorage.getItem("quiz_player_id") || ""
      : ""
  );
  const [state, setState] = useState(null);
  const [publicQuizName, setPublicQuizName] = useState(null);
  const [now, setNow] = useState(Date.now);
  const [questionForm, setQuestionForm] = useState(createBlankQuestion);
  const [revealIndex, setRevealIndex] = useState(0);
  const [status, setStatus] = useState("");
  const [savingBackground, setSavingBackground] = useState(false);
  const [nicknameSuggestions, setNicknameSuggestions] = useState([]);
  const [connectionState, setConnectionState] = useState("connecting");
  const [sets, setSets] = useState([]);
  const [selectedSetId, setSelectedSetId] = useState("");
  const selectedSet = useMemo(
    () => sets.find((s) => s.id === selectedSetId) || sets[0],
    [sets, selectedSetId]
  );
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [hostAuthenticated, setHostAuthenticated] = useState(false);
  const [hostAuthChecked, setHostAuthChecked] = useState(false);
  const [hostPassword, setHostPassword] = useState("");
  const [hostLoginBusy, setHostLoginBusy] = useState(false);
  const hostDrawer = useRef(null);
  const hostDrawerTrigger = useRef(null);
  const setsDrawer = useRef(null);
  const setsDrawerTrigger = useRef(null);

  const hasJoined = Boolean(playerId);
  const canObserveGame = isDisplay || (isHost ? hostAuthenticated : hasJoined);
  const currentQuestion = state?.question;
  const myAnswerIndex = state?.selfAnswer?.answerIndex;
  const alreadyAnswered = typeof myAnswerIndex === "number";
  const isRevealed = currentQuestion?.status === "revealed";
  const serverNow = now + ((state?.serverNow ?? now) - (state?.receivedAt ?? now));
  const millisecondsLeft = currentQuestion?.answerDeadline == null
    ? null
    : Math.max(0, currentQuestion.answerDeadline - serverNow);
  const secondsLeft = millisecondsLeft === null ? null : Math.ceil(millisecondsLeft / 1000);
  const timeRemainingPercent = millisecondsLeft === null ? 0 : Math.min(100,
    Math.max(0, millisecondsLeft / (currentQuestion.answerDeadline - currentQuestion.createdAt) * 100)
  );
  const timeIsUp = secondsLeft === 0;
  const answersClosed = isRevealed || timeIsUp;
  const canAnswer =
    hasJoined && !isHost && !isDisplay && currentQuestion?.status === "active" && !alreadyAnswered && !timeIsUp;
  const answersTotal = useMemo(
    () => (state?.answerCounts || []).reduce((a, b) => a + b, 0),
    [state?.answerCounts]
  );

  const sortedLeaderboard = useMemo(
    () => state?.leaderboard || [],
    [state?.leaderboard]
  );
  const activeSet = state?.activeSet;
  const quizName = activeSet?.name || currentQuestion?.setName ||
    (!canObserveGame ? publicQuizName : null);

  useEffect(() => {
    if (isHost || isDisplay || hasJoined) return;
    let disposed = false;
    let requestController = null;
    const loadQuizName = async () => {
      if (disposed || requestController) return;
      const controller = new AbortController();
      requestController = controller;
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const data = await fetchJson(`${API_BASE}/quiz-info`, {
          signal: controller.signal, cache: "no-store",
        });
        if (!disposed && !controller.signal.aborted) setPublicQuizName(data.name || null);
      } catch {
        // Keep the last known name during a temporary network failure.
      } finally {
        clearTimeout(timeout);
        requestController = null;
      }
    };
    loadQuizName();
    const refreshTimer = setInterval(loadQuizName, 5000);
    window.addEventListener("focus", loadQuizName);
    return () => {
      disposed = true;
      clearInterval(refreshTimer);
      requestController?.abort();
      window.removeEventListener("focus", loadQuizName);
    };
  }, [isHost, isDisplay, hasJoined]);

  useEffect(() => {
    document.title = quizName || "Millionaire Quiz";
  }, [quizName]);

  const activeSetLabel = activeSet
    ? `Set: ${activeSet.name} (${activeSet.index + 1 || 0}/${activeSet.total})`
    : "No set selected";

  useEffect(() => {
    if (!isHost) return;
    const controller = new AbortController();
    const requireLogin = () => {
      setHostAuthenticated(false);
      setHostAuthChecked(true);
      setSets([]);
      setState(null);
    };
    window.addEventListener("quiz-host-auth-required", requireLogin);
    fetchJson(`${API_BASE}/auth/session`, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) {
          setHostAuthenticated(Boolean(data.authenticated));
          setHostAuthChecked(true);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setHostAuthChecked(true);
      });
    return () => {
      controller.abort();
      window.removeEventListener("quiz-host-auth-required", requireLogin);
    };
  }, [isHost]);

  useEffect(() => {
    if (currentQuestion?.status !== "active" || currentQuestion?.answerDeadline == null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [currentQuestion?.id, currentQuestion?.status, currentQuestion?.answerDeadline]);

  const questionTimer = currentQuestion?.status === "active" || isRevealed ? (
    <div className={`answer-timer ${answersClosed ? "closed" : secondsLeft !== null && secondsLeft <= 5 ? "urgent" : ""}`}>
      {secondsLeft === null ? <p>{answersClosed ? "Answers closed" : "No time limit"}</p> : (
        <>
          <div className="answer-timer-label">
            <span>{answersClosed ? "Answers closed" : "Time remaining"}</span>
            <strong role="timer" aria-live="off">{secondsLeft} s</strong>
          </div>
          <div
            className="answer-timer-track"
            aria-hidden={answersClosed}
            role="progressbar"
            aria-label="Time remaining"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(timeRemainingPercent)}
            aria-valuetext={`${secondsLeft} seconds remaining`}
          >
            <div className="answer-timer-fill" style={{ width: `${answersClosed ? 0 : timeRemainingPercent}%` }} />
          </div>
        </>
      )}
    </div>
  ) : null;

  useEffect(() => {
    if (!canObserveGame) {
      setState(null);
      setConnectionState("idle");
      return;
    }
    const controller = new AbortController();
    setConnectionState("connecting");
    const loadState = async () => {
      try {
        const data = await fetchJson(
          `${API_BASE}/state${
            playerId ? `?playerId=${encodeURIComponent(playerId)}` : ""
          }`,
          { signal: controller.signal }
        );
        if (controller.signal.aborted) return;
        setState({ ...data, receivedAt: Date.now() });
        setConnectionState("connected");
      } catch {
        if (controller.signal.aborted) return;
        setConnectionState("disconnected");
      }
    };
    loadState();
    return () => controller.abort();
  }, [playerId, canObserveGame]);

  useEffect(() => {
    if (!canObserveGame) return;
    let active = true;
    const source = new EventSource(
      `${API_BASE}/events?updates=1${playerId ? `&playerId=${encodeURIComponent(playerId)}` : ""}`
    );
    source.onopen = () => active && setConnectionState("connected");
    source.onerror = () => active && setConnectionState("disconnected");
    source.addEventListener("state", (event) => {
      if (!active) return;
      try {
        const data = JSON.parse(event.data);
        setState({ ...data, receivedAt: Date.now() });
      } catch {
        // ignore parsing errors
      }
    });
    source.addEventListener("progress", (event) => {
      if (!active) return;
      try {
        const { questionId, ...progress } = JSON.parse(event.data);
        setState((previous) => previous?.question?.id === questionId
          ? { ...previous, ...progress, receivedAt: Date.now() }
          : previous);
      } catch {
        // A reconnect delivers a fresh full state.
      }
    });
    return () => {
      active = false;
      source.close();
    };
  }, [playerId, canObserveGame]);

  useEffect(() => {
    if (!isHost || !hostAuthenticated) return;
    const loadSets = async () => {
      try {
        const data = await fetchJson(`${API_BASE}/sets`);
        setSets(data.sets || []);
        if (!selectedSetId && data.sets?.length) {
          setSelectedSetId(data.sets[0].id);
        }
      } catch (error) {
        setStatus(error.message);
      }
    };
    loadSets();
  }, [isHost, hostAuthenticated]);

  const joinGame = async (nicknameOverride) => {
    const nameToUse = (nicknameOverride ?? nickname).trim();
    if (!nameToUse) return;
    try {
      setStatus("Joining...");
      setNicknameSuggestions([]);
      const storedId = localStorage.getItem("quiz_player_id") || playerId ||
        localStorage.getItem("quiz_device_player_id") || "";
      const data = await fetchJson(`${API_BASE}/join`, {
        method: "POST",
        body: JSON.stringify({ nickname: nameToUse, playerId: storedId }),
      });
      setNickname(nameToUse);
      setPlayerId(data.playerId);
      localStorage.setItem("quiz_player_id", data.playerId);
      localStorage.setItem("quiz_device_player_id", data.playerId);
      localStorage.setItem("quiz_nickname", data.nickname);
      setStatus("Ready to play!");
    } catch (error) {
      if (error.data?.suggestions?.length) {
        setNicknameSuggestions(error.data.suggestions);
        setStatus(error.message || "Nickname taken. Choose another.");
      } else {
        setStatus(error.message);
      }
    }
  };

  const submitQuestion = async () => {
    try {
      if (!questionForm.options[questionForm.correctIndex]?.trim()) {
        throw new Error("Select a non-empty correct answer.");
      }
      const correctIndex = questionForm.options
        .slice(0, questionForm.correctIndex).filter((option) => option.trim()).length;
      const trimmedOptions = questionForm.options
        .map((opt) => opt.trim())
        .filter(Boolean);
      await fetchJson(`${API_BASE}/question`, {
        method: "POST",
        body: JSON.stringify({
          prompt: questionForm.prompt.trim(),
          options: trimmedOptions,
          correctIndex,
          timeForAnswer: questionForm.timeForAnswer === "" ? null : Number(questionForm.timeForAnswer),
        }),
      });
      setQuestionForm(createBlankQuestion());
      setRevealIndex(0);
      setStatus("Question sent");
    } catch (error) {
      setStatus(error.message);
    }
  };

  const startSet = async () => {
    try {
      await fetchJson(`${API_BASE}/sets/start`, {
        method: "POST",
        body: JSON.stringify({ setId: selectedSetId }),
      });
      setStatus("Set loaded. Use Next to push a question.");
    } catch (error) {
      setStatus(error.message);
    }
  };

  const nextFromSet = async () => {
    try {
      await fetchJson(`${API_BASE}/sets/next`, { method: "POST" });
      setStatus("Set question sent");
    } catch (error) {
      setStatus(error.message);
    }
  };

  const revealFromSet = async () => {
    try {
      await fetchJson(`${API_BASE}/sets/reveal`, { method: "POST" });
      setStatus("Answer revealed");
    } catch (error) {
      setStatus(error.message);
    }
  };

  const restartGame = async () => {
    try {
      await fetchJson(`${API_BASE}/reset`, { method: "POST" });
      setStatus("Game restarted");
      setConfirmRestart(false);
    } catch (error) {
      setStatus(error.message);
      setConfirmRestart(false);
    }
  };

  const revealAnswer = async () => {
    try {
      await fetchJson(`${API_BASE}/reveal`, {
        method: "POST",
        body: JSON.stringify({ correctIndex: revealIndex }),
      });
      setStatus("Answer revealed");
    } catch (error) {
      setStatus(error.message);
    }
  };

  const submitAnswer = async (answerIndex) => {
    try {
      const questionId = currentQuestion.id;
      const result = await fetchJson(`${API_BASE}/answer`, {
        method: "POST",
        body: JSON.stringify({ playerId, answerIndex, nickname }),
      });
      setState((previous) => previous?.question?.id === questionId &&
        previous.question.status === "active" && result.questionId === questionId
        ? { ...previous, selfAnswer: result.selfAnswer }
        : previous);
      setStatus("Locked in");
    } catch (error) {
      setStatus(error.message);
    }
  };

  const leaveLobby = async () => {
    try {
      await fetchJson(`${API_BASE}/leave`, {
        method: "POST",
        body: JSON.stringify({ playerId }),
      });
      setStatus("You left the lobby");
    } catch (error) {
      setStatus(error.message);
    } finally {
      // Remember ownership of the nickname without keeping the player joined.
      if (playerId) localStorage.setItem("quiz_device_player_id", playerId);
      localStorage.removeItem("quiz_player_id");
      localStorage.removeItem("quiz_nickname");
      setPlayerId("");
      setNickname("");
      setNicknameSuggestions([]);
      setState(null);
    }
  };

  const answeredLabel = () => {
    if (!alreadyAnswered) return "";
    if (!isRevealed) return "Locked";
    return state?.selfAnswer?.correct ? "Correct" : "Wrong";
  };

  const openDisplay = () => {
    window.open("/display", "quiz-display", "noopener");
  };

  const selectedBackground = DISPLAY_BACKGROUNDS.find(
    (background) => background.id === state?.displayBackground
  ) || DISPLAY_BACKGROUNDS[0];

  const changeDisplayBackground = async (background) => {
    setSavingBackground(true);
    try {
      await fetchJson(`${API_BASE}/display/background`, {
        method: "POST",
        body: JSON.stringify({ background }),
      });
      setStatus("Audience display background updated");
    } catch (error) {
      setStatus(error.message);
    } finally {
      setSavingBackground(false);
    }
  };

  const loginHost = async (event) => {
    event.preventDefault();
    setHostLoginBusy(true);
    setStatus("");
    try {
      await fetchJson(`${API_BASE}/auth/login`, {
        method: "POST",
        body: JSON.stringify({ password: hostPassword }),
      });
      setHostPassword("");
      setHostAuthenticated(true);
    } catch (error) {
      setStatus(error.message);
    } finally { setHostLoginBusy(false); }
  };

  const logoutHost = async () => {
    try {
      await fetchJson(`${API_BASE}/auth/logout`, { method: "POST" });
      setHostAuthenticated(false);
      setSets([]);
      setState(null);
      setStatus("");
    } catch (error) { setStatus(error.message); }
  };

  if (isHost && !hostAuthenticated) {
    return (
      <div className="page">
        <header className="hero"><h1>Panel prowadzącego</h1></header>
        <section className="card">
          <h2>Zaloguj się, aby sterować grą</h2>
          {!hostAuthChecked ? <p className="muted">Sprawdzanie sesji…</p> : (
            <form className="stack" onSubmit={loginHost}>
              <label className="field">
                <span>Hasło prowadzącego</span>
                <input type="password" autoComplete="current-password" required
                  value={hostPassword} onChange={(event) => setHostPassword(event.target.value)} />
              </label>
              <button className="primary" disabled={hostLoginBusy || !hostPassword}>
                {hostLoginBusy ? "Logowanie…" : "Zaloguj"}
              </button>
              {status && <p className="status" role="alert">{status}</p>}
            </form>
          )}
        </section>
      </div>
    );
  }

  if (isDisplay) {
    const displayBackground = `url(${selectedBackground.image})`;
    return (
      <div
        className={`page display-page ${selectedBackground.id !== "oracle-redbull" ? "festive-display" : ""}`}
        style={{ backgroundImage: displayBackground }}
      >
        <header className="hero">
          <div>
            <p className="eyebrow">Live Trivia Lobby</p>
            <h1>{quizName || "Audience Display"}</h1>
            <p className="subhead">Current question and leaderboard only.</p>
            <div className="tags">
              <span className="pill">Display view</span>
              <span className="pill quiet">
                {connectionState === "connected" ? "Connected" : "Offline"}
              </span>
              <span className="pill quiet">{state?.playersOnline || 0} online</span>
            </div>
          </div>
        </header>
        <section className="grid display-grid">
          <div className="card accent">
            <div className="card-header">
              <h2>Current question</h2>
              <span className="badge">
                {currentQuestion?.status === "active"
                  ? "Live"
                  : currentQuestion?.status === "revealed"
                    ? "Revealed"
                    : "Idle"}
              </span>
            </div>
            {currentQuestion?.prompt ? (
              <>
                <p className="question-text">{currentQuestion.prompt}</p>
                {questionTimer}
                <div className={`options ${isRevealed ? "revealed" : ""}`}>
                  {currentQuestion.options.map((option, index) => {
                    const isCorrect =
                      isRevealed && currentQuestion.correctIndex === index;
                    return (
                      <div
                        key={option + index}
                        className={`option ${isCorrect ? "correct" : ""}`}
                      >
                        <span className="option-index">
                          {String.fromCharCode(65 + index)}
                        </span>
                        <span className="option-text">{option}</span>
                        {state?.answerCounts?.length ? (
                          <span className="pill quiet option-votes">
                            {state.answerCounts[index] || 0} votes
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                <div className="meta">
                  <span>Answers: {answersTotal}</span>
                </div>
              </>
            ) : (
              <p className="muted">Waiting for the host to send the next question.</p>
            )}
          </div>

          <div className="card">
            <div className="card-header">
              <h2>Leaderboard</h2>
              <span className="badge">Top players</span>
            </div>
            <p className="muted small">
              Players at 0 pts: {state?.zeroScorePlayers || 0}
            </p>
            <div className="leaderboard">
              {sortedLeaderboard.length === 0 && (
                <p className="muted">No players yet. Join to claim the top spot.</p>
              )}
              {sortedLeaderboard.map((player, idx) => (
                <div key={player.id} className="leader">
                  <div>
                    <span className="rank">#{idx + 1}</span>
                    <strong>{player.nickname}</strong>
                  </div>
                  <span className="score">{player.score} pts</span>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    );
  }

  const questionCard = (
    <div className="card accent">
      <div className="card-header">
        <h2>Current question</h2>
        <span className="badge">
          {currentQuestion?.status === "active"
            ? "Live"
            : currentQuestion?.status === "revealed"
              ? "Revealed"
              : "Idle"}
        </span>
      </div>
      {currentQuestion?.prompt ? (
        <>
          <p className="question-text">{currentQuestion.prompt}</p>
          {questionTimer}
          <div className={`options ${isRevealed ? "revealed" : ""}`}>
            {currentQuestion.options.map((option, index) => {
              const isMine = myAnswerIndex === index;
              const isCorrect =
                isRevealed && currentQuestion.correctIndex === index;
              return (
                <button
                  key={option + index}
                  className={`option ${
                    isCorrect ? "correct" : ""
                  } ${isMine ? "mine" : ""}`}
                  onClick={() => canAnswer && submitAnswer(index)}
                  disabled={!canAnswer}
                >
                  <span className="option-index">{String.fromCharCode(65 + index)}</span>
                  <span>{option}</span>
                </button>
              );
            })}
          </div>
          <div className="meta">
            <span>Answers: {state?.answerCounts?.reduce((a, b) => a + b, 0) || 0}</span>
            {currentQuestion.setName && (
              <span className="pill quiet">
                {currentQuestion.setName} — Q{(currentQuestion.setQuestionIndex || 0) + 1}
              </span>
            )}
            {alreadyAnswered && <span className="pill quiet">{answeredLabel()}</span>}
          </div>
        </>
      ) : (
        <p className="muted">Waiting for the host to send the next question.</p>
      )}
    </div>
  );

  const lobbyIdentity = (
    <div className="stack">
      <label className="field">
        <span>Nickname</span>
        <input
          value={nickname}
          onChange={(e) => setNickname(e.target.value)}
          placeholder="Enter a fun handle"
          disabled={hasJoined}
        />
      </label>
      {nicknameSuggestions.length > 0 && !hasJoined && (
        <>
          <p className="muted small">That name is taken. Try one of these:</p>
          <div className="actions">
            {nicknameSuggestions.map((option) => (
              <button
                key={option}
                className="secondary"
                onClick={() => joinGame(option)}
                type="button"
              >
                {option}
              </button>
            ))}
          </div>
        </>
      )}
      {!hasJoined && (
        <button className="primary" onClick={() => joinGame()} disabled={!nickname.trim()}>
          Join Lobby
        </button>
      )}
      {hasJoined && (
        <>
          <p className="muted">
            Player ID saved locally — {isHost ? "you can host and answer" : "you can start answering"}.
          </p>
          <div className="actions">
            <button className="secondary danger" onClick={leaveLobby}>
              Leave lobby
            </button>
          </div>
        </>
      )}
      {!isHost && status && <p className="status">{status}</p>}
    </div>
  );

  return (
    <div className="page">
      <header className="hero">
        <div>
          <p className="eyebrow">Live Trivia Lobby</p>
          <h1>{quizName || "Millionaire-Style Quiz"}</h1>
          {!isHost && (
            <p className="subhead">
              Host questions, join with a nickname, answer fast, and climb the leaderboard.
            </p>
          )}
          <div className="tags">
            <span className="pill">{isHost ? "Host view" : "Player view"}</span>
            <span className="pill quiet">
              {!canObserveGame ? "Not joined" : connectionState === "connected" ? "Connected" : "Offline"}
            </span>
            {canObserveGame && <span className="pill quiet">{state?.playersOnline || 0} online</span>}
          </div>
        </div>
        {isHost && (
          <div className="actions host-toolbar">
            <button
              ref={hostDrawerTrigger}
              className="secondary"
              type="button"
              aria-haspopup="dialog"
              aria-controls="host-settings"
              onClick={() => hostDrawer.current.showModal()}
            >
              Host settings
            </button>
            <button className="secondary" onClick={openDisplay}>
              Open display screen
            </button>
            <button className="secondary" onClick={logoutHost}>Wyloguj prowadzącego</button>
          </div>
        )}
      </header>

      <section className={isHost ? "grid host-grid" : "grid"}>
        {!isHost && hasJoined && questionCard}

        {!isHost && (
          <div className="card">
            <div className="card-header">
              <h2>{hasJoined ? `Welcome, ${nickname || "Player"}` : "Join the game"}</h2>
              <span className="badge">Step 1</span>
            </div>
            {lobbyIdentity}
          </div>
        )}

        {isHost && (
          <div className="card host-game-control">
            <div className="card-header">
              <h2>Game control</h2>
              <span className="badge">{activeSetLabel}</span>
            </div>
            <div className="stack">
              <div className="actions">
                <button
                  className="primary"
                  onClick={nextFromSet}
                  disabled={!activeSet || currentQuestion?.status === "active"}
                >
                  Next question
                </button>
                <button
                  className="primary ghost"
                  onClick={revealFromSet}
                  disabled={!activeSet || currentQuestion?.status !== "active"}
                >
                  Reveal answer
                </button>
                <button
                  ref={setsDrawerTrigger}
                  className="secondary"
                  type="button"
                  aria-haspopup="dialog"
                  aria-controls="host-question-sets"
                  onClick={() => setsDrawer.current.showModal()}
                >
                  Question sets
                </button>
                {!confirmRestart ? (
                  <button className="secondary danger" onClick={() => setConfirmRestart(true)}>
                    Restart game
                  </button>
                ) : (
                  <div className="confirm-row">
                    <span className="muted">Restart game?</span>
                    <div className="actions">
                      <button className="secondary danger" onClick={restartGame}>
                        Yes
                      </button>
                      <button className="secondary" onClick={() => setConfirmRestart(false)}>
                        No
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
            <p className="status" role="status">{status}</p>
          </div>
        )}

        {isHost && questionCard}

        {isHost && (
          <div className="card">
            <div className="card-header">
              <h2>Leaderboard</h2>
              <span className="badge">Top players</span>
            </div>
            <p className="muted small">Players at 0 pts: {state?.zeroScorePlayers || 0}</p>
            <div className="leaderboard">
              {sortedLeaderboard.length === 0 && (
                <p className="muted">No players yet. Join to claim the top spot.</p>
              )}
              {sortedLeaderboard.map((player, idx) => (
                <div
                  key={player.id}
                  className={`leader ${player.id === playerId ? "self" : ""}`}
                >
                  <div>
                    <span className="rank">#{idx + 1}</span>
                    <strong>{player.nickname}</strong>
                  </div>
                  <span className="score">{player.score} pts</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {canObserveGame && isRevealed && state?.answers?.length ? (
          <div className="card accent">
            <div className="card-header">
              <h2>Answer breakdown</h2>
              <span className="badge">Revealed</span>
            </div>
            <div className="answers">
              {state.answers.map((entry) => (
                <div key={entry.playerId} className="answer-row">
                  <span className={`pill ${entry.correct ? "good" : "bad"}`}>
                    {entry.correct ? "Correct" : "Wrong"}
                  </span>
                  <span className="name">{entry.nickname}</span>
                  <span className="option-label">
                    {String.fromCharCode(65 + entry.answerIndex)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </section>

      {isHost && (
        <HostDrawer
          id="host-question-sets"
          title="Question sets"
          dialogRef={setsDrawer}
          triggerRef={setsDrawerTrigger}
          status={status}
        >
          <div className="stack">
            <label className="field">
              <span>Select set</span>
              <select
                value={selectedSetId}
                onChange={(e) => setSelectedSetId(e.target.value)}
              >
                {sets.map((set) => (
                  <option key={set.id} value={set.id}>
                    {set.name} ({set.total})
                  </option>
                ))}
              </select>
            </label>
            <div className="actions">
              <button className="secondary" onClick={startSet} disabled={!selectedSetId}>
                Load set
              </button>
            </div>
            {selectedSet && (
              <div className="question-list">
                <p className="muted small">
                  Questions in "{selectedSet.name}" ({selectedSet.total || selectedSet.questions?.length || 0})
                </p>
                {selectedSet.questions?.map((q, idx) => {
                  const isCurrent =
                    activeSet?.id === selectedSet.id &&
                    activeSet?.index === idx &&
                    currentQuestion?.status !== "idle";
                  return (
                    <div key={idx} className={`question-chip ${isCurrent ? "current" : ""}`}>
                      <span className="pill quiet">Q{idx + 1}</span>
                      <span className="prompt">{q.prompt}</span>
                    </div>
                  );
                })}
              </div>
            )}
            {sets.length === 0 && (
              <p className="muted">No sets found on server. Add JSON under server/question_sets.</p>
            )}
          </div>
        </HostDrawer>
      )}

      {isHost && (
        <HostDrawer
          id="host-settings"
          title="Host settings"
          dialogRef={hostDrawer}
          triggerRef={hostDrawerTrigger}
          status={status}
        >
          <details className="host-drawer-section" name="host-settings-section">
            <summary>Audience display background</summary>
            <p className="muted small">Choose an image. The audience screen updates immediately.</p>
            <div className="background-options" role="group" aria-label="Audience display background">
              {DISPLAY_BACKGROUNDS.map((background) => (
                <button
                  key={background.id}
                  type="button"
                  className="background-choice"
                  aria-pressed={selectedBackground.id === background.id}
                  disabled={!state || savingBackground}
                  onClick={() => changeDisplayBackground(background.id)}
                >
                  <img src={background.image} alt="" />
                  <span>{background.label}</span>
                </button>
              ))}
            </div>
          </details>
          <details className="host-drawer-section" name="host-settings-section">
            <summary>Custom question</summary>
            <div className="stack">
              <div className="field">
                <label htmlFor="host-question-prompt">Question</label>
                <textarea
                  id="host-question-prompt"
                  value={questionForm.prompt}
                  onChange={(e) =>
                    setQuestionForm((prev) => ({ ...prev, prompt: e.target.value }))
                  }
                  placeholder="What is the capital of France?"
                  rows={2}
                />
              </div>
              {questionForm.options.map((opt, idx) => (
                <label key={idx} className="field">
                  <span>Option {idx + 1}</span>
                  <input
                    value={opt}
                    onChange={(e) => {
                      const next = [...questionForm.options];
                      next[idx] = e.target.value;
                      setQuestionForm((prev) => ({ ...prev, options: next }));
                    }}
                    placeholder={`Answer ${idx + 1}`}
                  />
                </label>
              ))}
              <label className="field">
                <span>Time for answer (seconds)</span>
                <input
                  type="number"
                  min="1"
                  step="1"
                  value={questionForm.timeForAnswer}
                  onChange={(e) => setQuestionForm((prev) => ({ ...prev, timeForAnswer: e.target.value }))}
                  placeholder="No time limit"
                />
              </label>
              <label className="field">
                <span>Correct answer (revealed automatically when time is up)</span>
                <select
                  value={questionForm.correctIndex}
                  onChange={(e) => setQuestionForm((prev) => ({ ...prev, correctIndex: Number(e.target.value) }))}
                >
                  {questionForm.options.map((option, index) => (
                    <option key={index} value={index}>
                      {String.fromCharCode(65 + index)} — {option || "Empty option"}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="secondary"
                onClick={() => setQuestionForm(createBlankQuestion())}
              >
                Clear
              </button>
              <button
                className="primary"
                onClick={submitQuestion}
                disabled={!questionForm.prompt.trim()}
              >
                Send question
              </button>
              {currentQuestion?.options?.length ? (
                <>
                  <label className="field">
                    <span>Reveal correct</span>
                    <select
                      value={revealIndex}
                      onChange={(e) => setRevealIndex(Number(e.target.value))}
                    >
                      {currentQuestion.options.map((opt, idx) => (
                        <option key={idx} value={idx}>
                          {String.fromCharCode(65 + idx)} — {opt}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    className="primary ghost"
                    onClick={revealAnswer}
                    disabled={currentQuestion.status !== "active"}
                  >
                    Reveal answer
                  </button>
                </>
              ) : null}
            </div>
          </details>
          <details className="host-drawer-section" name="host-settings-section">
            <summary>Host identity (optional)</summary>
            {lobbyIdentity}
          </details>
        </HostDrawer>
      )}
    </div>
  );
}

export default App;
