const webview = document.getElementById("opencodeWebview");
const lblTokenStats = document.getElementById("lblTokenStats");
const btnTokenStats = document.getElementById("btnTokenStats");
const tokenPopover = document.getElementById("tokenPopover");
const tokAllTotal = document.getElementById("tokAllTotal");
const tokAllInput = document.getElementById("tokAllInput");
const tokAllOutput = document.getElementById("tokAllOutput");
const tokAllReasoning = document.getElementById("tokAllReasoning");
const tokAllCache = document.getElementById("tokAllCache");
const tokCurTotal = document.getElementById("tokCurTotal");
const tokCurInput = document.getElementById("tokCurInput");
const tokCurOutput = document.getElementById("tokCurOutput");
const tokCurReasoning = document.getElementById("tokCurReasoning");
const tokCurCache = document.getElementById("tokCurCache");
const tokTrackedIps = document.getElementById("tokTrackedIps");
const ytPlayerHost = document.getElementById("ytPlayerHost");
const bgVideo = document.getElementById("bgVideo");
const bgAudio = document.getElementById("bgAudio");
const btnMuteToggle = document.getElementById("btnMuteToggle");
const rngVolume = document.getElementById("rngVolume");
const chkVideoQuick = document.getElementById("chkVideoQuick");
const chkVideoEnabled = document.getElementById("chkVideoEnabled");
const videoToggleLabel = document.getElementById("videoToggleLabel");
const inpYoutubeUrl = document.getElementById("inpYoutubeUrl");
const rngVideoOpacity = document.getElementById("rngVideoOpacity");
const lblVideoOpacity = document.getElementById("lblVideoOpacity");
const rngVideoSeek = document.getElementById("rngVideoSeek");
const lblVideoTime = document.getElementById("lblVideoTime");
const btnVideoPlayPause = document.getElementById("btnVideoPlayPause");
const btnVideoReplay = document.getElementById("btnVideoReplay");
const videoProgressText = document.getElementById("videoProgressText");
const webviewPlaceholder = document.getElementById("webviewPlaceholder");
const placeholderText = document.getElementById("placeholderText");

const txtAgentsMd = document.getElementById("txtAgentsMd");
const agentsSaveMsg = document.getElementById("agentsSaveMsg");
const chkAgentsEnabled = document.getElementById("chkAgentsEnabled");
const chkAgentsQuick = document.getElementById("chkAgentsQuick");
const agentsToggleLabel = document.getElementById("agentsToggleLabel");

let currentServerUrl = "http://127.0.0.1:28900";
let loadedWebviewUrl = "";
let activeMediaMode = "none"; // "youtube" | "local" | "none"
let hasSeparateAudio = false;
let videoEnabledState = true;
let isSeeking = false;
let pendingResumeTime = 0;
let lastSavedVideoTimeAt = 0;
let currentVolume = 0.25;
let currentMuted = false;

let ytPlayer = null;
let ytReady = false;
let ytApiLoading = false;
let ytTicker = null;

function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

document.getElementById("btnOpenVideoModal").addEventListener("click", () => openModal("modalVideo"));
document.getElementById("btnOpenAgentsModal").addEventListener("click", () => openModal("modalAgents"));

for (const btn of document.querySelectorAll(".modal-close")) {
  btn.addEventListener("click", () => closeModal(btn.dataset.close));
}

for (const backdrop of document.querySelectorAll(".modal-backdrop")) {
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) backdrop.classList.add("hidden");
  });
}

window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    for (const backdrop of document.querySelectorAll(".modal-backdrop")) {
      backdrop.classList.add("hidden");
    }
  }
});

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function getActiveMediaTimes() {
  if (activeMediaMode === "youtube" && ytPlayer && ytReady) {
    const cur = typeof ytPlayer.getCurrentTime === "function" ? ytPlayer.getCurrentTime() : 0;
    const dur = typeof ytPlayer.getDuration === "function" ? ytPlayer.getDuration() : 0;
    const state = typeof ytPlayer.getPlayerState === "function" ? ytPlayer.getPlayerState() : -1;
    return { cur, dur, paused: state !== 1 };
  }
  if (activeMediaMode === "local") {
    return { cur: bgVideo.currentTime, dur: bgVideo.duration, paused: bgVideo.paused };
  }
  return { cur: 0, dur: 0, paused: true };
}

function updateVideoTimeDisplay() {
  const { cur, dur, paused } = getActiveMediaTimes();
  lblVideoTime.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
  if (!isSeeking && Number.isFinite(dur) && dur > 0) {
    rngVideoSeek.value = String(Math.round((cur / dur) * 1000));
  }
  btnVideoPlayPause.textContent = paused ? "Phát tiếp" : "Tạm dừng";
}

function saveVideoPosition(force = false) {
  if (!videoEnabledState || activeMediaMode === "none" || pendingResumeTime > 0) return;
  const { cur } = getActiveMediaTimes();
  if (!Number.isFinite(cur) || cur <= 0) return;
  const now = Date.now();
  if (!force && now - lastSavedVideoTimeAt < 2000) return;
  lastSavedVideoTimeAt = now;
  const sec = Math.floor(cur);
  if (force) {
    window.studioApi.saveVideoTimeSync(sec);
  } else {
    void window.studioApi.saveSettings({ videoTime: sec });
  }
}

function syncAudioToVideo(forceSeek = false) {
  if (!hasSeparateAudio || !bgAudio.src) return;
  if (forceSeek || Math.abs(bgAudio.currentTime - bgVideo.currentTime) > 0.35) {
    bgAudio.currentTime = bgVideo.currentTime;
  }
}

let streamRetryCount = 0;

bgVideo.addEventListener("timeupdate", () => {
  if (activeMediaMode !== "local") return;
  updateVideoTimeDisplay();
  syncAudioToVideo(false);
  saveVideoPosition(false);
});
bgVideo.addEventListener("loadedmetadata", () => {
  if (activeMediaMode !== "local") return;
  if (pendingResumeTime > 0 && Number.isFinite(bgVideo.duration) && pendingResumeTime < bgVideo.duration) {
    const target = pendingResumeTime;
    pendingResumeTime = 0;
    if (Math.abs(bgVideo.currentTime - target) > 1.5) {
      bgVideo.currentTime = target;
    }
    if (hasSeparateAudio && Math.abs(bgAudio.currentTime - bgVideo.currentTime) > 1.5) {
      bgAudio.currentTime = bgVideo.currentTime;
    }
  } else {
    pendingResumeTime = 0;
  }
  updateVideoTimeDisplay();
  if (videoEnabledState) {
    bgVideo.play().catch(() => {});
  }
});
bgVideo.addEventListener("error", async () => {
  if (activeMediaMode !== "local" || !/^https?:\/\//i.test(bgVideo.currentSrc || bgVideo.src || "")) return;
  if (streamRetryCount >= 1) return;
  streamRetryCount += 1;
  const resumeAt = Math.max(0, Math.floor(bgVideo.currentTime || pendingResumeTime || 0));
  const refreshed = await window.studioApi.refreshYoutubeStream().catch(() => null);
  if (refreshed && refreshed.streamUrls && refreshed.streamUrls.videoUrl) {
    playDirectStreams(refreshed.streamUrls, resumeAt);
  }
});
bgVideo.addEventListener("seeked", () => {
  syncAudioToVideo(true);
  saveVideoPosition(true);
});
bgVideo.addEventListener("waiting", () => {
  if (hasSeparateAudio) bgAudio.pause();
});
bgVideo.addEventListener("playing", () => {
  updateVideoTimeDisplay();
  if (hasSeparateAudio && bgAudio.src && videoEnabledState) {
    syncAudioToVideo(true);
    bgAudio.play().catch(() => {});
  }
});
bgVideo.addEventListener("pause", () => {
  updateVideoTimeDisplay();
  if (hasSeparateAudio) bgAudio.pause();
  saveVideoPosition(true);
});
bgVideo.addEventListener("ended", () => {
  bgVideo.currentTime = 0;
  if (hasSeparateAudio) bgAudio.currentTime = 0;
  if (videoEnabledState) {
    bgVideo.play().catch(() => {});
    if (hasSeparateAudio) bgAudio.play().catch(() => {});
  }
});
window.addEventListener("beforeunload", () => saveVideoPosition(true));

function ensureYouTubeApiLoaded(onLoaded) {
  if (window.YT && window.YT.Player) {
    onLoaded();
    return;
  }
  const prevReady = window.onYouTubeIframeAPIReady;
  window.onYouTubeIframeAPIReady = () => {
    if (typeof prevReady === "function") prevReady();
    onLoaded();
  };
  if (!ytApiLoading) {
    ytApiLoading = true;
    const tag = document.createElement("script");
    tag.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(tag);
  }
}

function applyAudioToActivePlayer() {
  const pct = Math.round(currentVolume * 100);
  if (ytPlayer && ytReady) {
    if (typeof ytPlayer.setVolume === "function") ytPlayer.setVolume(pct);
    if (currentMuted || pct === 0) {
      if (typeof ytPlayer.mute === "function") ytPlayer.mute();
    } else if (typeof ytPlayer.unMute === "function") {
      ytPlayer.unMute();
    }
  }
  if (hasSeparateAudio) {
    bgVideo.muted = true;
    bgAudio.volume = currentVolume;
    bgAudio.muted = currentMuted;
  } else {
    bgVideo.volume = currentVolume;
    bgVideo.muted = currentMuted;
  }
  btnMuteToggle.textContent = currentMuted || pct === 0 ? "Mute" : `${pct}%`;
}

function startYouTubeTicker() {
  if (ytTicker) clearInterval(ytTicker);
  ytTicker = setInterval(() => {
    if (activeMediaMode === "youtube" && videoEnabledState) {
      updateVideoTimeDisplay();
      saveVideoPosition(false);
    }
  }, 1000);
}

function mountYouTubePlayer(videoId, startSeconds = 0) {
  ensureYouTubeApiLoaded(() => {
    if (ytPlayer && ytReady) {
      ytPlayer.loadVideoById({ videoId, startSeconds: Math.floor(startSeconds) });
      applyAudioToActivePlayer();
      return;
    }

    ytPlayerHost.innerHTML = `<div id="ytInnerPlayer"></div>`;
    ytPlayer = new window.YT.Player("ytInnerPlayer", {
      videoId,
      playerVars: {
        autoplay: videoEnabledState ? 1 : 0,
        controls: 0,
        disablekb: 1,
        fs: 0,
        iv_load_policy: 3,
        modestbranding: 1,
        rel: 0,
        playsinline: 1,
        vq: "hd1080",
        start: Math.floor(startSeconds),
      },
      events: {
        onReady: () => {
          ytReady = true;
          if (typeof ytPlayer.setPlaybackQuality === "function") {
            ytPlayer.setPlaybackQuality("hd1080");
          }
          applyAudioToActivePlayer();
          if (videoEnabledState) {
            ytPlayer.playVideo();
          } else {
            ytPlayer.pauseVideo();
          }
          startYouTubeTicker();
          updateVideoTimeDisplay();
        },
        onStateChange: (ev) => {
          updateVideoTimeDisplay();
          if (ev.data === window.YT.PlayerState.ENDED && videoEnabledState) {
            ytPlayer.seekTo(0, true);
            ytPlayer.playVideo();
          }
        },
        onError: (ev) => {
          videoProgressText.textContent = `YouTube Embed bị chặn (${ev.data}).`;
        },
      },
    });
  });
}

function playDirectStreams(streamUrls, resumeSec = 0) {
  if (ytPlayer && ytReady) ytPlayer.pauseVideo();
  ytPlayerHost.classList.add("hidden");
  activeMediaMode = "local";
  hasSeparateAudio = Boolean(streamUrls.audioUrl);
  streamRetryCount = 0;
  const sec = Math.max(0, Math.floor(Number(resumeSec) || 0));
  pendingResumeTime = sec;
  const frag = sec > 0 ? `#t=${sec}` : "";
  bgVideo.src = `${streamUrls.videoUrl}${frag}`;
  if (streamUrls.audioUrl) {
    bgAudio.src = `${streamUrls.audioUrl}${frag}`;
  } else {
    bgAudio.pause();
    bgAudio.removeAttribute("src");
  }
  applyAudioToActivePlayer();
  applyVideoEnabledState(videoEnabledState, false);
}

rngVideoSeek.addEventListener("mousedown", () => { isSeeking = true; });
rngVideoSeek.addEventListener("touchstart", () => { isSeeking = true; });
rngVideoSeek.addEventListener("input", () => {
  const { dur } = getActiveMediaTimes();
  if (Number.isFinite(dur) && dur > 0) {
    const target = (Number(rngVideoSeek.value) / 1000) * dur;
    lblVideoTime.textContent = `${formatTime(target)} / ${formatTime(dur)}`;
  }
});
rngVideoSeek.addEventListener("change", () => {
  const { dur } = getActiveMediaTimes();
  if (Number.isFinite(dur) && dur > 0) {
    const target = (Number(rngVideoSeek.value) / 1000) * dur;
    if (activeMediaMode === "youtube" && ytPlayer && ytReady) {
      ytPlayer.seekTo(target, true);
    } else if (activeMediaMode === "local") {
      bgVideo.currentTime = target;
      if (hasSeparateAudio) bgAudio.currentTime = target;
    }
    saveVideoPosition(true);
  }
  isSeeking = false;
});

function toggleMediaPlayPause() {
  if (!videoEnabledState || activeMediaMode === "none") return;
  const { paused } = getActiveMediaTimes();
  if (activeMediaMode === "youtube" && ytPlayer && ytReady) {
    if (paused) ytPlayer.playVideo();
    else ytPlayer.pauseVideo();
  } else if (activeMediaMode === "local") {
    if (paused) {
      bgVideo.play().catch(() => {});
      if (hasSeparateAudio && bgAudio.src) bgAudio.play().catch(() => {});
    } else {
      bgVideo.pause();
      if (hasSeparateAudio) bgAudio.pause();
    }
  }
}

let pickingProjectFolder = false;

webview.addEventListener("dom-ready", () => {
  webview
    .executeJavaScript(`
      if (!window.__studioClickBound) {
        window.__studioClickBound = true;
        document.addEventListener("dblclick", (ev) => {
          if (ev.target && ev.target.closest && ev.target.closest("button, a, input, textarea, select, [role='button'], [contenteditable]")) return;
          console.debug("__STUDIO_TOGGLE_MEDIA__");
        }, true);

        const interceptWebDirPicker = () => {
          const dialogs = document.querySelectorAll("[role='dialog'], [data-slot='dialog-content']");
          for (const dlg of dialogs) {
            if (dlg.dataset.studioHandled) continue;
            const btns = Array.from(dlg.querySelectorAll("button"));
            const selectBtn = btns.find((b) => b.textContent && b.textContent.trim() === "Select folder");
            const cancelBtn = btns.find((b) => b.textContent && b.textContent.trim() === "Cancel");
            if (selectBtn && cancelBtn) {
              dlg.dataset.studioHandled = "1";
              window.__studioActiveDirDialog = dlg;
              const portal = dlg.closest("[data-kobalte-portal]") || dlg.parentElement?.parentElement || dlg.parentElement;
              const hideEl = (el) => {
                if (!el) return;
                el.style.opacity = "0";
                el.style.pointerEvents = "none";
              };
              hideEl(portal);
              hideEl(dlg.parentElement);
              hideEl(dlg);
              console.debug("__STUDIO_OPEN_PROJECT__");
              break;
            }
          }
        };
        const obs = new MutationObserver(interceptWebDirPicker);
        obs.observe(document.documentElement, { childList: true, subtree: true });
        interceptWebDirPicker();

        window.__studioApplyPickedFolder = async (folderPath) => {
          const dlg = window.__studioActiveDirDialog;
          window.__studioActiveDirDialog = null;
          if (!dlg || !dlg.isConnected) return false;
          const btns = Array.from(dlg.querySelectorAll("button"));
          const selectBtn = btns.find((b) => b.textContent && b.textContent.trim() === "Select folder");
          const cancelBtn = btns.find((b) => b.textContent && b.textContent.trim() === "Cancel");
          if (!folderPath) {
            if (cancelBtn) cancelBtn.click();
            return false;
          }
          const inp = dlg.querySelector("input");
          if (inp) {
            inp.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
            setter.call(inp, folderPath);
            inp.dispatchEvent(new Event("input", { bubbles: true }));
            inp.dispatchEvent(new Event("change", { bubbles: true }));
            await new Promise((r) => setTimeout(r, 250));
            const sendEnter = () => {
              inp.dispatchEvent(
                new KeyboardEvent("keydown", {
                  key: "Enter",
                  code: "Enter",
                  keyCode: 13,
                  which: 13,
                  bubbles: true,
                  cancelable: true,
                })
              );
            };
            sendEnter();
            setTimeout(() => {
              if (dlg.isConnected) sendEnter();
            }, 450);
          }
          const slash = String.fromCharCode(92);
          const normalizedTarget = folderPath.split(slash).join("/").toLowerCase();
          const deadline = Date.now() + 2600;
          while (Date.now() < deadline) {
            if (!dlg.isConnected) return true;
            const txt = (dlg.textContent || "").split(slash).join("/").toLowerCase();
            if (txt.includes(normalizedTarget)) {
              if (selectBtn && !selectBtn.disabled) {
                selectBtn.click();
                return true;
              }
            }
            await new Promise((r) => setTimeout(r, 60));
          }
          if (!dlg.isConnected) return true;
          if (cancelBtn) cancelBtn.click();
          return false;
        };
      }
    `)
    .catch((err) => console.error("[studio] webview hook error:", err));
});

webview.addEventListener("console-message", async (ev) => {
  if (ev.message === "__STUDIO_TOGGLE_MEDIA__") {
    toggleMediaPlayPause();
    return;
  }
  if (ev.message === "__STUDIO_OPEN_PROJECT__" && !pickingProjectFolder) {
    pickingProjectFolder = true;
    try {
      const picked = await window.studioApi.pickProjectFolder();
      const folderPath = picked && picked.folderPath ? picked.folderPath : "";
      const applied = await webview.executeJavaScript(
        `window.__studioApplyPickedFolder(${JSON.stringify(folderPath)});`
      );
      if (!applied && picked && picked.encoded) {
        await webview.executeJavaScript(
          `window.location.assign(${JSON.stringify(`/${picked.encoded}/session`)});`
        );
      }
    } finally {
      pickingProjectFolder = false;
    }
  }
});

btnVideoPlayPause.addEventListener("click", toggleMediaPlayPause);

btnVideoReplay.addEventListener("click", () => {
  if (activeMediaMode === "youtube" && ytPlayer && ytReady) {
    ytPlayer.seekTo(0, true);
    ytPlayer.playVideo();
  } else if (activeMediaMode === "local") {
    bgVideo.currentTime = 0;
    if (hasSeparateAudio) bgAudio.currentTime = 0;
    bgVideo.play().catch(() => {});
    if (hasSeparateAudio) bgAudio.play().catch(() => {});
  }
  saveVideoPosition(true);
});

function renderServerStatus(st) {
  currentServerUrl = st.authUrl || st.url || currentServerUrl;
  if (st.status === "running") {
    webviewPlaceholder.classList.add("hidden");
    webview.classList.remove("hidden");
    if (loadedWebviewUrl !== currentServerUrl) {
      loadedWebviewUrl = currentServerUrl;
      webview.src = currentServerUrl;
    }
  } else {
    webviewPlaceholder.classList.remove("hidden");
    webview.classList.add("hidden");
    placeholderText.textContent = st.lastError
      ? `Server error: ${st.lastError}`
      : `OpenCode ${st.status}...`;
  }
}

function syncAgentsToggleUi(enabled) {
  chkAgentsEnabled.checked = Boolean(enabled);
  chkAgentsQuick.checked = Boolean(enabled);
  agentsToggleLabel.textContent = enabled ? "ON" : "OFF";
}

async function applyAgentsToggle(enabled, restart = true) {
  syncAgentsToggleUi(enabled);
  const res = await window.studioApi.saveAgentsMd({
    text: txtAgentsMd.value,
    enabled,
  });
  agentsSaveMsg.textContent = res.active
    ? "Auto JB đang BẬT (AGENTS.md)"
    : enabled
      ? "Đang BẬT (ô trống)"
      : "Auto JB đang TẮT (giữ nháp)";
  if (restart) {
    loadedWebviewUrl = "";
    await window.studioApi.restartServer();
  }
}

chkAgentsQuick.addEventListener("change", () => {
  void applyAgentsToggle(chkAgentsQuick.checked, true);
});

chkAgentsEnabled.addEventListener("change", () => {
  void applyAgentsToggle(chkAgentsEnabled.checked, false);
});

document.getElementById("btnLoadAgentsFile").addEventListener("click", async () => {
  const picked = await window.studioApi.pickAgentsFile();
  if (picked) {
    txtAgentsMd.value = picked.content;
    syncAgentsToggleUi(true);
    agentsSaveMsg.textContent = `Đã nạp vào AGENTS.md: ${picked.filePath}`;
  }
});

document.getElementById("btnClearAgents").addEventListener("click", () => {
  txtAgentsMd.value = "";
  agentsSaveMsg.textContent = "Đã xóa trắng ô nhập";
});

document.getElementById("btnSaveAgentsAll").addEventListener("click", async () => {
  await applyAgentsToggle(chkAgentsEnabled.checked, true);
  closeModal("modalAgents");
});

function renderTokenStats(snap) {
  if (!snap || !snap.allTime || !snap.currentIp) return;
  lblTokenStats.textContent = snap.pillLabel;

  tokAllTotal.textContent = snap.allTime.total.toLocaleString("en-US");
  tokAllInput.textContent = snap.allTime.input.toLocaleString("en-US");
  tokAllOutput.textContent = snap.allTime.output.toLocaleString("en-US");
  tokAllReasoning.textContent = snap.allTime.reasoning.toLocaleString("en-US");
  tokAllCache.textContent = snap.allTime.cacheRead.toLocaleString("en-US");

  tokCurTotal.textContent = snap.currentIp.total.toLocaleString("en-US");
  tokCurInput.textContent = snap.currentIp.input.toLocaleString("en-US");
  tokCurOutput.textContent = snap.currentIp.output.toLocaleString("en-US");
  tokCurReasoning.textContent = snap.currentIp.reasoning.toLocaleString("en-US");
  tokCurCache.textContent = snap.currentIp.cacheRead.toLocaleString("en-US");
  tokTrackedIps.textContent = String(snap.trackedIps ?? 1);
}

btnTokenStats.addEventListener("click", (ev) => {
  ev.stopPropagation();
  const rect = btnTokenStats.getBoundingClientRect();
  const left = Math.max(10, Math.min(window.innerWidth - 246, rect.left));
  tokenPopover.style.left = `${Math.round(left)}px`;
  tokenPopover.style.top = `${Math.round(rect.bottom + 8)}px`;
  tokenPopover.classList.toggle("hidden");
  void window.studioApi.getTokenStats().then(renderTokenStats);
});

document.addEventListener("click", (ev) => {
  if (!tokenPopover.classList.contains("hidden") && !tokenPopover.contains(ev.target) && ev.target !== btnTokenStats) {
    tokenPopover.classList.add("hidden");
  }
});

window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    tokenPopover.classList.add("hidden");
  }
});

document.getElementById("btnResetApp").addEventListener("click", async () => {
  if (ytPlayer && ytReady) ytPlayer.pauseVideo();
  ytPlayerHost.classList.add("hidden");
  bgVideo.pause();
  bgAudio.pause();
  bgVideo.removeAttribute("src");
  bgAudio.removeAttribute("src");
  bgVideo.classList.add("hidden");

  activeMediaMode = "none";
  hasSeparateAudio = false;
  pendingResumeTime = 0;
  inpYoutubeUrl.value = "";
  txtAgentsMd.value = "";
  syncAgentsToggleUi(false);
  applyVideoEnabledState(false, false);
  lblVideoTime.textContent = "00:00 / 00:00";
  rngVideoSeek.value = "0";
  videoProgressText.textContent = "Đã reset sạch về mặc định.";
  loadedWebviewUrl = "";

  const res = await window.studioApi.resetApp();
  if (res && res.tokenStats) renderTokenStats(res.tokenStats);
});

window.studioApi.onServerStatus(renderServerStatus);
window.studioApi.onTokenStats(renderTokenStats);
window.studioApi.onStreamReady((payload) => {
  if (payload && payload.streamUrls && payload.streamUrls.videoUrl) {
    videoEnabledState = true;
    playDirectStreams(payload.streamUrls, payload.resumeSec || 0);
    videoProgressText.textContent = `Đang phát trực tiếp 1080p (${payload.videoId}).`;
  }
});
window.studioApi.onAutoRotated(() => {
  loadedWebviewUrl = "";
});

function applyVideoEnabledState(enabled, persist = true) {
  const hasSource = activeMediaMode !== "none";
  videoEnabledState = Boolean(enabled) && hasSource;
  chkVideoQuick.checked = videoEnabledState;
  chkVideoEnabled.checked = videoEnabledState;
  videoToggleLabel.textContent = videoEnabledState ? "ON" : "OFF";

  if (videoEnabledState && activeMediaMode === "youtube") {
    bgVideo.pause();
    bgAudio.pause();
    bgVideo.classList.add("hidden");
    ytPlayerHost.classList.remove("hidden");
    if (ytPlayer && ytReady) ytPlayer.playVideo();
  } else if (videoEnabledState && activeMediaMode === "local") {
    if (ytPlayer && ytReady) ytPlayer.pauseVideo();
    ytPlayerHost.classList.add("hidden");
    bgVideo.classList.remove("hidden");
    bgVideo.play().catch(() => {});
  } else {
    if (ytPlayer && ytReady) ytPlayer.pauseVideo();
    ytPlayerHost.classList.add("hidden");
    bgVideo.pause();
    bgAudio.pause();
    bgVideo.classList.add("hidden");
  }

  if (persist) {
    void window.studioApi.saveSettings({ videoEnabled: Boolean(enabled) });
  }
}

chkVideoQuick.addEventListener("change", () => applyVideoEnabledState(chkVideoQuick.checked, true));
chkVideoEnabled.addEventListener("change", () => applyVideoEnabledState(chkVideoEnabled.checked, true));

rngVideoOpacity.addEventListener("input", () => {
  const pct = Math.min(100, Math.max(5, Number(rngVideoOpacity.value)));
  const op = pct / 100;
  lblVideoOpacity.textContent = `${pct}%`;
  document.documentElement.style.setProperty("--video-opacity", String(op));
  void window.studioApi.saveSettings({ videoOpacity: op });
});

document.getElementById("btnDownloadYoutube").addEventListener("click", async () => {
  const url = inpYoutubeUrl.value.trim();
  if (!url) {
    videoProgressText.textContent = "Vui lòng dán link YouTube.";
    return;
  }
  const btn = document.getElementById("btnDownloadYoutube");
  btn.disabled = true;
  videoProgressText.textContent = "Đang lấy luồng phát trực tiếp từ YouTube...";
  try {
    const res = await window.studioApi.setYoutubeVideo(url);
    videoEnabledState = true;
    if (res.streamUrls && res.streamUrls.videoUrl) {
      playDirectStreams(res.streamUrls, 0);
      videoProgressText.textContent = `Đang phát trực tiếp 1080p (${res.videoId}).`;
    } else {
      activeMediaMode = "youtube";
      hasSeparateAudio = false;
      bgVideo.pause();
      bgAudio.pause();
      bgVideo.removeAttribute("src");
      bgAudio.removeAttribute("src");
      applyVideoEnabledState(true, true);
      mountYouTubePlayer(res.videoId, 0);
      videoProgressText.textContent = `Đang phát qua YouTube IFrame (${res.videoId}).`;
    }
  } catch (err) {
    videoProgressText.textContent = `Lỗi: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btnPickVideoFile").addEventListener("click", async () => {
  const res = await window.studioApi.pickVideoFile();
  if (res) {
    if (ytPlayer && ytReady) ytPlayer.pauseVideo();
    ytPlayerHost.classList.add("hidden");
    activeMediaMode = "local";
    hasSeparateAudio = false;
    pendingResumeTime = 0;
    bgAudio.pause();
    bgAudio.removeAttribute("src");
    bgVideo.src = res.bgVideoUrl;
    applyAudioToActivePlayer();
    applyVideoEnabledState(true, true);
    videoProgressText.textContent = `Đang phát file: ${res.filePath}`;
  }
});

function persistAudioSettings() {
  applyAudioToActivePlayer();
  void window.studioApi.saveSettings({
    videoVolume: currentVolume,
    videoMuted: currentMuted,
  });
}

btnMuteToggle.addEventListener("click", () => {
  currentMuted = !currentMuted;
  persistAudioSettings();
});

rngVolume.addEventListener("input", () => {
  currentVolume = Math.min(100, Math.max(0, Number(rngVolume.value))) / 100;
  if (currentVolume > 0 && currentMuted) currentMuted = false;
  persistAudioSettings();
});

(async () => {
  const boot = await window.studioApi.getBootstrap();
  txtAgentsMd.value = boot.agentsMdText || "";
  syncAgentsToggleUi(Boolean(boot.settings.agentsEnabled));

  const vOpacity = Math.min(1, Math.max(0.05, Number(boot.settings.videoOpacity ?? 0.28)));
  document.documentElement.style.setProperty("--video-opacity", String(vOpacity));
  rngVideoOpacity.value = Math.round(vOpacity * 100);
  lblVideoOpacity.textContent = `${rngVideoOpacity.value}%`;
  inpYoutubeUrl.value = boot.settings.lastYoutubeUrl || "";

  currentVolume = Math.min(1, Math.max(0, Number(boot.settings.videoVolume ?? 0.25)));
  currentMuted = Boolean(boot.settings.videoMuted);
  rngVolume.value = Math.round(currentVolume * 100);

  const resumeSec = 0;
  videoEnabledState = boot.settings.videoEnabled !== false;

  if (boot.bgVideoUrl) {
    activeMediaMode = "local";
    hasSeparateAudio = false;
    pendingResumeTime = resumeSec;
    bgVideo.src = boot.bgVideoUrl;
  } else if (boot.streamUrls && boot.streamUrls.videoUrl) {
    playDirectStreams(boot.streamUrls, resumeSec);
  } else if (boot.youtubeVideoId) {
    activeMediaMode = "youtube";
    videoProgressText.textContent = `Đang kết nối luồng YouTube (${boot.youtubeVideoId})...`;
  } else {
    activeMediaMode = "none";
  }

  applyAudioToActivePlayer();
  applyVideoEnabledState(videoEnabledState && activeMediaMode !== "none", false);
  renderServerStatus(boot.serverStatus);
  void window.studioApi.getTokenStats().then(renderTokenStats);
})();
