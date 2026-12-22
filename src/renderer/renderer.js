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

const chkProxyEnabled = document.getElementById("chkProxyEnabled");
const proxyToggleLabel = document.getElementById("proxyToggleLabel");
const selProxyProto = document.getElementById("selProxyProto");
const inpProxyQuick = document.getElementById("inpProxyQuick");
const btnAddProxy = document.getElementById("btnAddProxy");
const txtProxiesRaw = document.getElementById("txtProxiesRaw");
const inpProxyXoayKey = document.getElementById("inpProxyXoayKey");
const btnRotateProxyNow = document.getElementById("btnRotateProxyNow");
const btnSaveProxyAll = document.getElementById("btnSaveProxyAll");
const proxySaveMsg = document.getElementById("proxySaveMsg");

let currentServerUrl = "http://127.0.0.1:28900";
let loadedBaseServerUrl = "";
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
document.getElementById("btnOpenProxyModal").addEventListener("click", () => openModal("modalProxy"));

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

function saveVideoPosition(force = false, sync = false) {
  if (!videoEnabledState || activeMediaMode === "none" || pendingResumeTime > 0) return;
  const { cur } = getActiveMediaTimes();
  if (!Number.isFinite(cur) || cur <= 0) return;
  const now = Date.now();
  if (!force && now - lastSavedVideoTimeAt < 2000) return;
  lastSavedVideoTimeAt = now;
  const sec = Math.floor(cur);
  if (sync) {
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
window.addEventListener("beforeunload", () => saveVideoPosition(true, true));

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
  bgVideo.pause();
  bgAudio.pause();
  bgVideo.src = `${streamUrls.videoUrl}${frag}`;
  bgVideo.load();
  if (streamUrls.audioUrl) {
    bgAudio.src = `${streamUrls.audioUrl}${frag}`;
    bgAudio.load();
  } else {
    bgAudio.removeAttribute("src");
    bgAudio.load();
  }
  applyAudioToActivePlayer();
  applyVideoEnabledState(videoEnabledState, false);
  if (videoEnabledState) {
    bgVideo.play().catch(() => {});
  }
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

let lastMediaToggleAt = 0;
function toggleMediaPlayPause() {
  if (!videoEnabledState || activeMediaMode === "none") return;
  const now = Date.now();
  if (now - lastMediaToggleAt < 120) return;
  lastMediaToggleAt = now;

  if (activeMediaMode === "youtube" && ytPlayer && ytReady) {
    const st = typeof ytPlayer.getPlayerState === "function" ? ytPlayer.getPlayerState() : 2;
    const isPlayingOrBuffering = st === 1 || st === 3;
    if (isPlayingOrBuffering) ytPlayer.pauseVideo();
    else ytPlayer.playVideo();
  } else if (activeMediaMode === "local") {
    if (bgVideo.paused) {
      bgVideo.play().catch(() => {});
      if (hasSeparateAudio && bgAudio.src) bgAudio.play().catch(() => {});
    } else {
      bgVideo.pause();
      if (hasSeparateAudio) bgAudio.pause();
    }
  }
}

let pickingProjectFolder = false;
let pendingAutoRetryAfterRotate = false;

webview.addEventListener("dom-ready", () => {
  webview
    .executeJavaScript(`
      (() => {
        if (!window.__studioClickBound) {
          window.__studioClickBound = true;
        const isInteractiveOrChatTarget = (rawTarget) => {
          const el0 = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : rawTarget;
          if (!el0 || typeof el0.closest !== "function") return true;
          const blockedSelector = [
            "button", "a", "input", "textarea", "select", "option",
            "details", "summary", "label", "form", "dialog",
            "pre", "code", "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "td", "th", "svg", "path",
            "[contenteditable]",
            "[role='button']", "[role='link']", "[role='menuitem']", "[role='option']", "[role='tab']",
            "[role='switch']", "[role='checkbox']", "[role='radio']", "[role='combobox']",
            "[role='textbox']", "[role='listitem']", "[role='treeitem']", "[role='dialog']",
            "[tabindex]:not([tabindex='-1'])",
            "[aria-expanded]", "[aria-pressed]", "[aria-selected]", "[aria-checked]", "[aria-haspopup]", "[aria-controls]",
            "[data-state]", "[data-action]", "[data-interactive]", "[onclick]",
            "[data-component*='tool']", "[data-component*='prompt']", "[data-component*='composer']",
            "[data-component*='collapsible']", "[data-component*='accordion']", "[data-component*='session']",
            "[data-slot*='trigger']", "[data-slot*='collapsible']", "[data-slot*='accordion']",
            "[data-slot*='prompt']", "[data-slot*='composer']", "[data-slot*='input']", "[data-slot*='button']"
          ].join(", ");
          if (el0.closest(blockedSelector)) return true;
          if (el0.children && el0.children.length === 0 && (el0.textContent || "").trim().length > 0) {
            return true;
          }
          for (let el = el0, depth = 0; el && el !== document.body && el !== document.documentElement; el = el.parentElement, depth += 1) {
            const cur = window.getComputedStyle ? window.getComputedStyle(el).cursor : "";
            if (cur && cur !== "auto" && cur !== "default") return true;
            if (depth <= 6 && typeof el.querySelector === "function") {
              if (el.querySelector("textarea, input:not([type='hidden']), [contenteditable='true'], [contenteditable='']")) {
                const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                if (rect && rect.height > 0 && rect.height <= 360) return true;
              }
            }
          }
          return false;
        };
        document.addEventListener("click", (ev) => {
          if (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
          if (isInteractiveOrChatTarget(ev.target)) return;
          const sel = window.getSelection && window.getSelection().toString();
          if (sel && sel.length > 0) return;
          console.debug("__STUDIO_TOGGLE_MEDIA__");
        }, true);

        const checkRateLimitUi = () => {};

        let lastAddTriggerAt = 0;
        const triggerNativeAdd = (ev) => {
          if (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
          }
          const now = Date.now();
          if (now - lastAddTriggerAt < 400) return;
          lastAddTriggerAt = now;
          console.debug("__STUDIO_OPEN_PROJECT__");
        };

        const hitAddProjectButton = (ev) => {
          const ps = document.getElementById("project-switcher");
          const candidates = ps
            ? [...ps.querySelectorAll("button, [role='option'], [role='menuitem']")]
            : [...document.querySelectorAll("button, [role='button'], [role='menuitem']")];
          for (const btn of candidates) {
            const txt = (btn.textContent || "").trim();
            const isAdd = ps
              ? txt.startsWith("Add project") || txt.startsWith("+ Add project") || txt.startsWith("New project")
              : txt === "Add project" || txt === "+ Add project" || txt === "Open project" || txt === "Add a project to get started";
            if (!isAdd) continue;
            if (ev.target === btn || btn.contains(ev.target)) return true;
            const r = btn.getBoundingClientRect();
            if (
              r.width > 0 &&
              r.height > 0 &&
              ev.clientX >= r.left &&
              ev.clientX <= r.right &&
              ev.clientY >= r.top &&
              ev.clientY <= r.bottom
            ) {
              return true;
            }
          }
          return false;
        };

        for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
          window.addEventListener(
            type,
            (ev) => {
              if (hitAddProjectButton(ev)) {
                if (type === "pointerdown" || type === "click") triggerNativeAdd(ev);
                else {
                  ev.preventDefault();
                  ev.stopPropagation();
                  ev.stopImmediatePropagation();
                }
              }
            },
            true
          );
        }

        window.addEventListener(
          "keydown",
          (ev) => {
            if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && (ev.code === "KeyO" || ev.key.toLowerCase() === "o")) {
              triggerNativeAdd(ev);
              return;
            }
            if (ev.key === "Enter") {
              const ps = document.getElementById("project-switcher");
              if (!ps) return;
              const addBtn = [...ps.querySelectorAll("button, [role='option']")].find((el) => {
                const t = (el.textContent || "").trim();
                return t.startsWith("Add project") || t.startsWith("+ Add project");
              });
              if (addBtn && (document.activeElement === addBtn || addBtn.getAttribute("aria-selected") === "true")) {
                triggerNativeAdd(ev);
              }
            }
          },
          true
        );

        const interceptWebDirPicker = () => {
          checkRateLimitUi();
          const dialogs = document.querySelectorAll("#directory-picker, [role='dialog'], [data-slot='dialog-content']");
          for (const dlg of dialogs) {
            if (dlg.dataset.studioHandled) continue;
            const btns = Array.from(dlg.querySelectorAll("button"));
            const selectBtn = btns.find((b) => b.textContent && b.textContent.trim() === "Select folder");
            const cancelBtn = btns.find((b) => b.textContent && b.textContent.trim() === "Cancel");
            if (selectBtn && cancelBtn) {
              dlg.dataset.studioHandled = "1";
              cancelBtn.click();
              triggerNativeAdd(null);
              break;
            }
          }
        };
        const obs = new MutationObserver(interceptWebDirPicker);
        obs.observe(document.documentElement, { childList: true, subtree: true });
        interceptWebDirPicker();

        window.__studioSelectRegisteredProject = async (targetDir, baseName) => {
          const setFilter = (q) => {
            const ta = document.querySelector("textarea[aria-label*='Search']") || document.querySelector("textarea");
            if (ta) {
              ta.focus();
              ta.value = q;
              ta.dispatchEvent(new InputEvent("input", { data: q, inputType: "insertText", bubbles: true }));
            }
          };

          const tryClickTarget = () => {
            const ps = document.getElementById("project-switcher");
            if (!ps) return false;
            const items = [...ps.querySelectorAll("button")];
            const matches = items.filter((el) => {
              const txt = (el.textContent || "").trim();
              const aria = el.getAttribute("aria-label") || "";
              if (
                !txt ||
                txt.startsWith("Add project") ||
                txt.startsWith("+ Add project") ||
                txt.startsWith("Other projects") ||
                txt === "Back to projects" ||
                txt === "Worktrees"
              ) {
                return false;
              }
              return aria.includes(targetDir) || txt === baseName || txt.includes(baseName);
            });
            const exact =
              matches.find((el) => (el.getAttribute("aria-label") || "").includes(targetDir)) ||
              matches.find((el) => (el.textContent || "").trim() === baseName) ||
              matches[0];
            if (!exact) return false;
            exact.click();
            return true;
          };

          if (!document.getElementById("project-switcher")) {
            let chooseBtn = [...document.querySelectorAll("button")].find((x) => x.textContent && x.textContent.includes("Choose project"));
            if (!chooseBtn) {
              const newBtn = [...document.querySelectorAll("button")].find((x) => x.textContent && x.textContent.trim() === "New session");
              if (newBtn) newBtn.click();
              const d0 = performance.now() + 400;
              while (performance.now() < d0) {
                chooseBtn = [...document.querySelectorAll("button")].find((x) => x.textContent && x.textContent.includes("Choose project"));
                if (chooseBtn) break;
                await new Promise((r) => setTimeout(r, 16));
              }
            }
            if (chooseBtn) chooseBtn.click();
          }

          let drilledOther = false;
          let filteredMain = false;
          const t0 = performance.now();
          const deadline = t0 + 700;
          while (performance.now() < deadline) {
            const ps = document.getElementById("project-switcher");
            if (ps) {
              if (!filteredMain) {
                filteredMain = true;
                if (tryClickTarget()) return true;
                setFilter(baseName);
              }
              if (tryClickTarget()) return true;

              if (!drilledOther && performance.now() - t0 > 45) {
                const ob = [...ps.querySelectorAll("button")].find((b) => b.textContent && b.textContent.trim().startsWith("Other projects"));
                if (ob) {
                  drilledOther = true;
                  ob.click();
                  await new Promise((r) => setTimeout(r, 25));
                  setFilter(baseName);
                }
              }
            }
            await new Promise((r) => setTimeout(r, 16));
          }
          return false;
        };
      }
        return true;
      })()
    `)
    .catch((err) => console.error("[studio] webview hook error:", err));

  if (pendingAutoRetryAfterRotate) {
    pendingAutoRetryAfterRotate = false;
    setTimeout(() => {
      webview
        .executeJavaScript(`
          (() => {
            const btns = [...document.querySelectorAll("button")];
            const retry = btns.find((b) => b.textContent && /^retry$/i.test(b.textContent.trim()) && !b.disabled);
            if (retry) retry.click();
          })()
        `)
        .catch(() => {});
    }, 1200);
  }
});

webview.addEventListener("console-message", async (ev) => {
  if (ev.message === "__STUDIO_TOGGLE_MEDIA__") {
    toggleMediaPlayPause();
    return;
  }
  if (ev.message === "__STUDIO_RATE_LIMIT__") {
    void window.studioApi.triggerAutoRotate("ui-rate-limit");
    return;
  }
  if (ev.message === "__STUDIO_OPEN_PROJECT__" && !pickingProjectFolder) {
    pickingProjectFolder = true;
    try {
      const picked = await window.studioApi.pickProjectFolder();
      if (!picked || !picked.folderPath) {
        const hasSwitcher = await webview
          .executeJavaScript(`Boolean(document.getElementById("project-switcher"))`)
          .catch(() => false);
        if (hasSwitcher) {
          await window.studioApi.dismissWebviewOverlay(webview.getWebContentsId());
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 35));
      await webview.executeJavaScript(
        `(async () => Boolean(window.__studioSelectRegisteredProject && (await window.__studioSelectRegisteredProject(${JSON.stringify(picked.folderPath)}, ${JSON.stringify(picked.baseName)}))))()`
      );
      webview.focus();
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
    if (loadedBaseServerUrl !== currentServerUrl || !loadedWebviewUrl) {
      loadedBaseServerUrl = currentServerUrl;
      loadedWebviewUrl = currentServerUrl;
      webview.src = currentServerUrl;
    }
  } else if (!loadedWebviewUrl) {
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
  if (restart && res.restarted) {
    loadedBaseServerUrl = "";
    loadedWebviewUrl = "";
  }
}

chkAgentsQuick.addEventListener("change", () => {
  void applyAgentsToggle(chkAgentsQuick.checked, true);
});

chkAgentsEnabled.addEventListener("change", () => {
  void applyAgentsToggle(chkAgentsEnabled.checked, false);
});

let agentsAutoSaveTimer = null;

txtAgentsMd.addEventListener("input", () => {
  if (agentsAutoSaveTimer) clearTimeout(agentsAutoSaveTimer);
  agentsAutoSaveTimer = setTimeout(() => {
    void window.studioApi.saveAgentsMd({
      text: txtAgentsMd.value,
      enabled: chkAgentsEnabled.checked,
    });
    agentsSaveMsg.textContent = chkAgentsEnabled.checked
      ? "Đã tự động lưu Auto JB (AGENTS.md)"
      : "Đã tự động lưu nháp Auto JB";
  }, 250);
});

document.getElementById("btnLoadAgentsFile").addEventListener("click", async () => {
  const picked = await window.studioApi.pickAgentsFile();
  if (picked) {
    txtAgentsMd.value = picked.content;
    await applyAgentsToggle(true, true);
    agentsSaveMsg.textContent = `Đã nạp & lưu vào AGENTS.md: ${picked.filePath}`;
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
  loadedBaseServerUrl = "";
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
  pendingAutoRetryAfterRotate = false;
});
let openSessionRetryTimer = null;
let lastOpenedSessionId = "";
let lastOpenedSessionAt = 0;

function buildSessionTargetUrl(baseUrl, sessionId) {
  try {
    const parsed = new URL(baseUrl || currentServerUrl || "http://127.0.0.1:28900");
    parsed.searchParams.set("session", String(sessionId));
    return parsed.toString();
  } catch {
    const clean = String(baseUrl || currentServerUrl || "http://127.0.0.1:28900").replace(/\/+$/, "");
    return `${clean}/?session=${encodeURIComponent(String(sessionId))}`;
  }
}

window.studioApi.onOpenSession((payload) => {
  if (!payload || !payload.sessionId) return;
  if (openSessionRetryTimer) {
    clearTimeout(openSessionRetryTimer);
    openSessionRetryTimer = null;
  }
  const sidRaw = String(payload.sessionId).trim();
  if (!sidRaw) return;
  const now = Date.now();
  if (lastOpenedSessionId === sidRaw && now - lastOpenedSessionAt < 5000) {
    return;
  }
  const sidLiteral = JSON.stringify(sidRaw);
  const targetUrl = typeof payload.url === "string" && payload.url.includes(`session=${encodeURIComponent(sidRaw)}`)
    ? payload.url
    : buildSessionTargetUrl(currentServerUrl, sidRaw);

  openSessionRetryTimer = setTimeout(() => {
    openSessionRetryTimer = null;
    webview
      .executeJavaScript(`
        (() => {
          const sid = ${sidLiteral};
          const params = new URLSearchParams(location.search || "");
          if (params.get("session") === sid || (location.pathname && location.pathname.includes(sid))) {
            return "already";
          }
          const exact =
            document.querySelector('a[href*="' + sid + '"]') ||
            document.querySelector('[data-session-id="' + sid + '"]');
          if (exact && typeof exact.click === "function") {
            exact.click();
            return "clicked";
          }
          return "reload";
        })()
      `)
      .catch(() => "reload")
      .then((res) => {
        lastOpenedSessionId = sidRaw;
        lastOpenedSessionAt = Date.now();
        if (res === "already" || res === "clicked") return;
        loadedWebviewUrl = targetUrl;
        webview.src = targetUrl;
      });
  }, 250);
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

function formatProxyWithProto(rawLine, defaultProto) {
  const entry = String(rawLine || "").trim();
  if (!entry || entry.startsWith("#")) return "";
  if (/^[a-z0-9+.-]+:\/\//i.test(entry)) return entry;
  const proto = String(defaultProto || "http").toLowerCase();
  const hostPortUserPass = entry.match(/^([^:\s@]+):(\d{1,5}):([^:\s@]+):(.+)$/);
  if (hostPortUserPass) {
    const [, h, p, u, pw] = hostPortUserPass;
    return `${proto}://${encodeURIComponent(u)}:${encodeURIComponent(pw)}@${h}:${p}`;
  }
  return `${proto}://${entry}`;
}

function normalizeProxyBlock(rawText, defaultProto) {
  const lines = String(rawText || "")
    .split(/[\r\n,]+/)
    .map((line) => formatProxyWithProto(line, defaultProto))
    .filter(Boolean);
  return [...new Set(lines)];
}

function syncProxyToggleUi(enabled) {
  chkProxyEnabled.checked = Boolean(enabled);
  proxyToggleLabel.textContent = enabled ? "ON" : "OFF";
}

function appendQuickProxy() {
  const proto = selProxyProto.value || "socks5";
  const added = normalizeProxyBlock(inpProxyQuick.value, proto);
  if (added.length === 0) return;
  const current = normalizeProxyBlock(txtProxiesRaw.value, proto);
  const merged = [...new Set([...current, ...added])];
  txtProxiesRaw.value = merged.join("\n");
  inpProxyQuick.value = "";
  proxySaveMsg.textContent = `Đã thêm ${added.length} proxy (${proto.toUpperCase()}) — bấm Lưu & Áp Dụng.`;
}

btnAddProxy.addEventListener("click", appendQuickProxy);
inpProxyQuick.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    appendQuickProxy();
  }
});

chkProxyEnabled.addEventListener("change", () => {
  syncProxyToggleUi(chkProxyEnabled.checked);
});

btnSaveProxyAll.addEventListener("click", async () => {
  const proto = selProxyProto.value || "socks5";
  const normalized = normalizeProxyBlock(txtProxiesRaw.value, proto);
  txtProxiesRaw.value = normalized.join("\n");
  btnSaveProxyAll.disabled = true;
  proxySaveMsg.textContent = "Đang lưu...";
  try {
    const res = await window.studioApi.saveSettings({
      proxyEnabled: chkProxyEnabled.checked,
      proxiesRaw: txtProxiesRaw.value,
      proxyXoayKey: inpProxyXoayKey.value.trim(),
      autoRotateStrategy: normalized.length > 0 || inpProxyXoayKey.value.trim() ? "proxy-then-warp" : "warp",
    });
    const invalidCount = Array.isArray(res?.invalidProxies) ? res.invalidProxies.length : 0;
    const validCount = res?.proxyState?.proxies?.length ?? normalized.length;
    proxySaveMsg.textContent = invalidCount > 0
      ? `Đã lưu ${validCount} proxy (${invalidCount} dòng sai định dạng).`
      : `Đã lưu ${validCount} proxy.`;
    if (chkProxyEnabled.checked && validCount > 0) {
      void window.studioApi.rotateProxy().catch(() => {});
    }
    if (invalidCount === 0) {
      closeModal("modalProxy");
    }
  } catch (err) {
    proxySaveMsg.textContent = `Lỗi lưu: ${err?.message || err}`;
  } finally {
    btnSaveProxyAll.disabled = false;
  }
});

btnRotateProxyNow.addEventListener("click", async () => {
  btnRotateProxyNow.disabled = true;
  proxySaveMsg.textContent = "Đang xoay IP...";
  try {
    await window.studioApi.rotateProxy();
    proxySaveMsg.textContent = "Đã xoay sang route mới.";
  } catch (err) {
    proxySaveMsg.textContent = `Lỗi xoay: ${err?.message || err}`;
  } finally {
    btnRotateProxyNow.disabled = false;
  }
});

(async () => {
  const boot = await window.studioApi.getBootstrap();
  txtAgentsMd.value = boot.agentsMdText || "";
  syncAgentsToggleUi(Boolean(boot.settings.agentsEnabled));
  syncProxyToggleUi(boot.settings.proxyEnabled !== false);
  txtProxiesRaw.value = boot.settings.proxiesRaw || "";
  inpProxyXoayKey.value = boot.settings.proxyXoayKey || "";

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
