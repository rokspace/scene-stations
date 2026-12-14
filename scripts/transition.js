export const MODULE_ID = "scene-stations";

let stationContainer = null;
let stationSprite = null;
let activeRafId = null;
let activeTransitionSound = null;
let soundSessionId = 0;

const transitionOffscreenIds = new Set();
const transitionVisibleIds = new Set();

/**
 * Legge la configurazione dai flag della scena.
 */
export function getStationConfig(scene) {
  return {
    enabled: Boolean(scene?.getFlag(MODULE_ID, "enabled")),
    direction: scene?.getFlag(MODULE_ID, "direction") ?? "bottom-to-top",
    tilesPerStation: Math.max(1, Number(scene?.getFlag(MODULE_ID, "tilesPerStation")) || 30),
    duration: Math.max(200, Number(scene?.getFlag(MODULE_ID, "duration")) || 2000),
    currentIndex: Math.max(0, Number(scene?.getFlag(MODULE_ID, "currentIndex")) || 0),
    transitionSound: scene?.getFlag(MODULE_ID, "transitionSound") ?? ""
  };
}

/**
 * Ritorna true se l'elemento deve scorrere con lo sfondo (default: true).
 */
export function shouldScrollWithBg(doc) {
  return doc?.getFlag(MODULE_ID, "scrollWithBg") ?? true;
}

/**
 * Ricostruisce gli edge della scena usando l'API v14 (senza warning di deprecazione).
 */
function refreshSceneEdges(scene) {
  if (typeof scene?.initializeEdges === "function") {
    scene.initializeEdges();
  } else {
    canvas.edges?.refresh();
  }
}

/**
 * Nasconde completamente dal canvas (anche per il GM) Token, Luci e Muri fuori stazione.
 */
export function applyOffscreenVisibility(placeable) {
  if (!placeable?.document) return;
  const id = placeable.document.id;

  let offscreen;
  if (transitionOffscreenIds.has(id)) {
    offscreen = true;
  } else if (transitionVisibleIds.has(id)) {
    offscreen = false;
  } else {
    offscreen = Boolean(placeable.document.getFlag(MODULE_ID, "isOffscreen"));
  }

  placeable.visible = !offscreen;
  placeable.renderable = !offscreen;
  if (placeable.mesh) {
    placeable.mesh.visible = !offscreen;
    placeable.mesh.renderable = !offscreen;
  }
}

/**
 * Riallinea la visibilità di tutti i placeable sulla scena corrente.
 */
export function syncAllOffscreenVisibility() {
  if (!canvas?.ready) return;
  for (const t of canvas.tokens?.placeables ?? []) applyOffscreenVisibility(t);
  for (const l of canvas.lighting?.placeables ?? []) applyOffscreenVisibility(l);
  for (const w of canvas.walls?.placeables ?? []) applyOffscreenVisibility(w);
}

/**
 * Avvia il suono di transizione in loop sul client locale.
 */
async function startTransitionSound(src) {
  stopTransitionSound();
  if (!src) return;

  const session = ++soundSessionId;
  const Audio = foundry.audio?.AudioHelper ?? AudioHelper;

  try {
    // push = false perché animateToStation gira già su tutti i client connessi
    const sound = await Audio.play({ src, volume: 0.8, autoplay: true, loop: true }, false);
    if (!sound) return;

    // Se l'animazione è già terminata mentre il file caricava, ferma subito il suono
    if (session !== soundSessionId) {
      sound.stop();
      return;
    }

    activeTransitionSound = sound;
  } catch (err) {
    console.warn(`${MODULE_ID} | Impossibile riprodurre il suono di transizione:`, err);
  }
}

/**
 * Ferma immediatamente il suono di transizione.
 */
function stopTransitionSound() {
  soundSessionId++;
  if (activeTransitionSound) {
    activeTransitionSound.stop();
    activeTransitionSound = null;
  }
}

/**
 * Calcola geometria, dimensioni e numero di stazioni dalla texture del background.
 */
export function computeStationMetrics(scene, texture, config) {
  const gridSize = scene.grid.size || 100;
  const { x, y, width: sceneW, height: sceneH } = canvas.dimensions.sceneRect;
  const isVertical = config.direction === "bottom-to-top" || config.direction === "top-to-bottom";

  // Mantiene le proporzioni originali dell'immagine adattandola all'asse perpendicolare allo scorrimento
  const texW = texture.width || sceneW;
  const texH = texture.height || sceneH;

  let spriteW, spriteH, windowW, windowH, totalStations;

  if (isVertical) {
    const scale = sceneW / texW;
    spriteW = sceneW;
    spriteH = texH * scale;
    windowW = sceneW;
    windowH = Math.min(config.tilesPerStation * gridSize, spriteH);
    totalStations = Math.max(1, Math.ceil(spriteH / windowH));
  } else {
    const scale = sceneH / texH;
    spriteH = sceneH;
    spriteW = texW * scale;
    windowH = sceneH;
    windowW = Math.min(config.tilesPerStation * gridSize, spriteW);
    totalStations = Math.max(1, Math.ceil(spriteW / windowW));
  }

  return { x, y, spriteW, spriteH, windowW, windowH, totalStations, isVertical };
}

/**
 * Calcola la posizione (x, y) dello sprite per un determinato indice di stazione.
 */
function getTargetPosition(metrics, direction, index) {
  const { x, y, spriteW, spriteH, windowW, windowH } = metrics;
  const maxOffsetY = Math.max(0, spriteH - windowH);
  const maxOffsetX = Math.max(0, spriteW - windowW);

  switch (direction) {
    case "bottom-to-top": {
      const offset = Math.max(0, maxOffsetY - index * windowH);
      return { x, y: y - offset };
    }
    case "top-to-bottom": {
      const offset = Math.min(maxOffsetY, index * windowH);
      return { x, y: y - offset };
    }
    case "left-to-right": {
      const offset = Math.min(maxOffsetX, index * windowW);
      return { x: x - offset, y };
    }
    case "right-to-left": {
      const offset = Math.max(0, maxOffsetX - index * windowW);
      return { x: x - offset, y };
    }
    default:
      return { x, y };
  }
}

/**
 * Rimuove il layer personalizzato e ripristina il background standard di Foundry.
 */
export function teardownStationLayer() {
  if (activeRafId) {
    cancelAnimationFrame(activeRafId);
    activeRafId = null;
  }
  stopTransitionSound();
  transitionOffscreenIds.clear();
  transitionVisibleIds.clear();

  if (stationContainer) {
    canvas.primary?.removeChild(stationContainer);
    stationContainer.destroy({ children: true });
    stationContainer = null;
    stationSprite = null;
  }
  if (canvas.primary?.background) {
    canvas.primary.background.renderable = true;
  }
}

/**
 * Inizializza il background mascherato alla stazione corrente.
 * Ritorna il numero totale di stazioni calcolato (utile per il dock GM).
 */
export async function setupStationLayer(scene) {
  teardownStationLayer();

  if (!canvas?.ready || canvas.scene?.id !== scene?.id) return 0;

  const config = getStationConfig(scene);
  const bgSrc = getLevelBackgroundSrc(scene);
  if (!config.enabled || !bgSrc) return 0;

  const loadTex = foundry.canvas?.loadTexture ?? loadTexture;
  const PrimaryGroup = foundry.canvas?.groups?.PrimaryCanvasGroup ?? PrimaryCanvasGroup;

  const texture = await loadTex(bgSrc);
  if (!texture) return 0;

  const metrics = computeStationMetrics(scene, texture, config);
  const clampedIndex = Math.clamp(config.currentIndex, 0, metrics.totalStations - 1);
  const pos = getTargetPosition(metrics, config.direction, clampedIndex);

  if (canvas.primary.background) {
    canvas.primary.background.renderable = false;
  }

  stationContainer = new PIXI.Container();
  stationContainer.elevation = -Infinity;
  stationContainer.sortLayer = PrimaryGroup.SORT_LAYERS.SCENE;
  stationContainer.sort = 1;

  const mask = new PIXI.Graphics();
  mask.beginFill(0xffffff);
  mask.drawRect(metrics.x, metrics.y, metrics.windowW, metrics.windowH);
  mask.endFill();
  stationContainer.addChild(mask);
  stationContainer.mask = mask;

  stationSprite = new PIXI.Sprite(texture);
  stationSprite.width = metrics.spriteW;
  stationSprite.height = metrics.spriteH;
  stationSprite.position.set(pos.x, pos.y);

  stationContainer.addChild(stationSprite);
  canvas.primary.addChild(stationContainer);
  canvas.primary.sortDirty = true;

  return metrics.totalStations;
}

/**
 * Anima lo scorrimento fluido verso la nuova stazione.
 */
export function animateToStation(scene, targetIndex) {
  if (!canvas?.ready || canvas.scene?.id !== scene.id) return Promise.resolve();

  if (!stationSprite || stationSprite.destroyed) {
    return setupStationLayer(scene);
  }

  const config = getStationConfig(scene);
  const metrics = computeStationMetrics(scene, stationSprite.texture, config);
  const clampedIndex = Math.clamp(targetIndex, 0, metrics.totalStations - 1);
  const targetPos = getTargetPosition(metrics, config.direction, clampedIndex);

  if (activeRafId) {
    cancelAnimationFrame(activeRafId);
    activeRafId = null;
  }

  const startX = stationSprite.x;
  const startY = stationSprite.y;
  const deltaX = targetPos.x - startX;
  const deltaY = targetPos.y - startY;
  const duration = Math.max(200, Number(config.duration) || 2000);

  if (Math.abs(deltaX) < 0.5 && Math.abs(deltaY) < 0.5) {
    return Promise.resolve();
  }

  const gridSize = scene.grid.size || 100;
  const rect = canvas.dimensions.sceneRect;
  const isInside = (px, py) =>
    px >= rect.x && px <= rect.x + rect.width &&
    py >= rect.y && py <= rect.y + rect.height;

  transitionOffscreenIds.clear();
  transitionVisibleIds.clear();

  // 1. Token che scorrono (sia in uscita che in entrata)
  const scrollingTokens = canvas.tokens.placeables
    .filter((t) => shouldScrollWithBg(t.document) && t.mesh)
    .map((t) => {
      const src = t.document._source ?? t.document;
      const wasOffscreen = Boolean(t.document.getFlag(MODULE_ID, "isOffscreen"));
      const basePos = wasOffscreen
        ? (t.document.getFlag(MODULE_ID, "virtualPos") ?? { x: src.x, y: src.y })
        : { x: src.x, y: src.y };
      const savedPerception = wasOffscreen ? t.document.getFlag(MODULE_ID, "savedTokenPerception") : null;
      const halfW = (t.document.width * gridSize) / 2;
      const halfH = (t.document.height * gridSize) / 2;

      return {
        placeable: t,
        doc: t.document,
        mesh: t.mesh,
        activeSightEnabled: savedPerception ? savedPerception.sightEnabled : (src.sight?.enabled ?? false),
        activeLightDim: savedPerception ? savedPerception.lightDim : (src.light?.dim ?? 0),
        activeLightBright: savedPerception ? savedPerception.lightBright : (src.light?.bright ?? 0),
        startX: basePos.x,
        startY: basePos.y,
        halfW,
        halfH,
        gmHidden: !wasOffscreen && Boolean(src.hidden)
      };
    });

  // 2. Luci che scorrono (sia in uscita che in entrata)
  const scrollingLights = canvas.lighting.placeables
    .filter((l) => shouldScrollWithBg(l.document))
    .map((l) => {
      const src = l.document._source ?? l.document;
      const wasOffscreen = Boolean(l.document.getFlag(MODULE_ID, "isOffscreen"));
      const basePos = wasOffscreen
        ? (l.document.getFlag(MODULE_ID, "virtualPos") ?? { x: src.x, y: src.y })
        : { x: src.x, y: src.y };

      return {
        placeable: l,
        doc: l.document,
        startX: basePos.x,
        startY: basePos.y
      };
    });

  // 3. Muri che scorrono (sia in uscita che in entrata)
  const scrollingWalls = canvas.walls.placeables
    .filter((w) => shouldScrollWithBg(w.document))
    .map((w) => {
      const src = w.document._source ?? w.document;
      const wasOffscreen = Boolean(w.document.getFlag(MODULE_ID, "isOffscreen"));
      const baseC = wasOffscreen
        ? (w.document.getFlag(MODULE_ID, "virtualC") ?? src.c)
        : src.c;
      const saved = wasOffscreen ? w.document.getFlag(MODULE_ID, "savedWallProps") : null;

      return {
        placeable: w,
        doc: w.document,
        activeProps: saved ?? {
          move: src.move,
          sight: src.sight,
          light: src.light,
          sound: src.sound
        },
        startC: [...baseC]
      };
    });

  // Maschera PIXI per tagliare i token esattamente sul bordo della scena durante lo scorrimento
  const tokenMask = new PIXI.Graphics();
  tokenMask.beginFill(0xffffff);
  tokenMask.drawRect(rect.x, rect.y, rect.width, rect.height);
  tokenMask.endFill();
  canvas.primary.addChild(tokenMask);

  for (const st of scrollingTokens) {
    if (!st.mesh.destroyed) {
      st.placeable.position.set(st.startX, st.startY);
      st.mesh.position.set(st.startX + st.halfW, st.startY + st.halfH);
      st.mesh.mask = tokenMask;
      st.placeable.mask = tokenMask;
      if (!st.gmHidden) {
        transitionVisibleIds.add(st.doc.id);
        st.placeable.visible = true;
        st.placeable.renderable = true;
        st.mesh.visible = true;
        st.mesh.renderable = true;
      }
    }
  }

  const cleanupMask = () => {
    for (const st of scrollingTokens) {
      if (!st.mesh.destroyed) {
        st.mesh.mask = null;
        st.placeable.mask = null;
      }
    }
    if (!tokenMask.destroyed) {
      canvas.primary.removeChild(tokenMask);
      tokenMask.destroy();
    }
  };

  const startTime = performance.now();
  startTransitionSound(config.transitionSound);

  return new Promise((resolve) => {
    const step = async (now) => {
      if (!stationSprite || stationSprite.destroyed) {
        activeRafId = null;
        stopTransitionSound();
        transitionOffscreenIds.clear();
        transitionVisibleIds.clear();
        cleanupMask();
        return resolve();
      }

      const elapsed = now - startTime;
      const t = Math.min(1, elapsed / duration);
      const ease = 0.5 - 0.5 * Math.cos(Math.PI * t);

      const curDX = deltaX * ease;
      const curDY = deltaY * ease;

      if (t < 1) {
        // Muove lo sfondo
        stationSprite.position.set(startX + curDX, startY + curDY);

        // Muove i token e aggiorna le sorgenti (rimuovendole se fuori bordo)
        for (const st of scrollingTokens) {
          if (st.mesh.destroyed) continue;
          const curX = st.startX + curDX;
          const curY = st.startY + curDY;
          const centerX = curX + st.halfW;
          const centerY = curY + st.halfH;
          const inside = isInside(centerX, centerY);

          st.doc.x = curX;
          st.doc.y = curY;
          st.doc.hidden = st.gmHidden || !inside;
          if (st.doc.sight) st.doc.sight.enabled = inside ? st.activeSightEnabled : false;
          if (st.doc.light) {
            st.doc.light.dim = inside ? st.activeLightDim : 0;
            st.doc.light.bright = inside ? st.activeLightBright : 0;
          }
          st.placeable.position.set(curX, curY);
          st.mesh.position.set(centerX, centerY);
          st.placeable.initializeSources?.({ deleted: !inside });
        }

        // Muove le luci e aggiorna la sorgente luminosa (rimuovendola se fuori bordo)
        for (const sl of scrollingLights) {
          const curX = sl.startX + curDX;
          const curY = sl.startY + curDY;
          const inside = isInside(curX, curY);

          sl.doc.x = curX;
          sl.doc.y = curY;
          sl.doc.hidden = !inside;
          sl.placeable.position.set(curX, curY);
          sl.placeable.visible = inside;
          sl.placeable.renderable = inside;
          sl.placeable.initializeLightSource({ deleted: !inside });
        }

        // Muove i muri e aggiorna l'Edge per ombre e visione in tempo reale
        for (const sw of scrollingWalls) {
          const c = [
            sw.startC[0] + curDX,
            sw.startC[1] + curDY,
            sw.startC[2] + curDX,
            sw.startC[3] + curDY
          ];
          const midX = (c[0] + c[2]) / 2;
          const midY = (c[1] + c[3]) / 2;
          const inside = isInside(c[0], c[1]) || isInside(c[2], c[3]) || isInside(midX, midY);

          const move = inside ? sw.activeProps.move : 0;
          const sight = inside ? sw.activeProps.sight : 0;
          const light = inside ? sw.activeProps.light : 0;
          const sound = inside ? sw.activeProps.sound : 0;

          sw.doc.c = c;
          sw.doc.move = move;
          sw.doc.sight = sight;
          sw.doc.light = light;
          sw.doc.sound = sound;

          if (sw.placeable.edge) {
            sw.placeable.edge.a.set(c[0], c[1]);
            sw.placeable.edge.b.set(c[2], c[3]);
            sw.placeable.edge.move = move;
            sw.placeable.edge.sight = sight;
            sw.placeable.edge.light = light;
            sw.placeable.edge.sound = sound;
          }

          sw.placeable.visible = inside;
          sw.placeable.renderable = inside;
          sw.placeable.renderFlags?.set({ refreshLine: true });
        }

        if (scrollingWalls.length) {
          refreshSceneEdges(scene);
        }
        if (scrollingLights.length || scrollingWalls.length || scrollingTokens.length) {
          canvas.perception.update({
            initializeLighting: true,
            initializeVision: scrollingWalls.length > 0 || scrollingTokens.length > 0,
            refreshLighting: true,
            refreshVision: scrollingWalls.length > 0 || scrollingTokens.length > 0
          });
        }

        activeRafId = requestAnimationFrame(step);
      } else {
        stationSprite.position.set(targetPos.x, targetPos.y);
        activeRafId = null;
        stopTransitionSound();

        // Blocca subito lo stato finale PRIMA del salvataggio su DB (nessun rollback a orig -> nessun flash)
        for (const st of scrollingTokens) {
          const finalX = st.startX + deltaX;
          const finalY = st.startY + deltaY;
          const nextInside = isInside(finalX + st.halfW, finalY + st.halfH);

          transitionVisibleIds.delete(st.doc.id);
          if (!nextInside) {
            transitionOffscreenIds.add(st.doc.id);
            if (st.placeable.controlled) st.placeable.release();
            st.doc.hidden = true;
            if (st.doc.sight) st.doc.sight.enabled = false;
            if (st.doc.light) {
              st.doc.light.dim = 0;
              st.doc.light.bright = 0;
            }
            st.placeable.initializeSources?.({ deleted: true });
            if (!st.mesh.destroyed) {
              st.placeable.visible = false;
              st.placeable.renderable = false;
              st.mesh.visible = false;
              st.mesh.renderable = false;
            }
          } else {
            transitionOffscreenIds.delete(st.doc.id);
            if (!st.mesh.destroyed) {
              st.placeable.position.set(finalX, finalY);
              st.mesh.position.set(finalX + st.halfW, finalY + st.halfH);
            }
          }
        }

        for (const sl of scrollingLights) {
          const finalX = sl.startX + deltaX;
          const finalY = sl.startY + deltaY;
          const nextInside = isInside(finalX, finalY);

          if (!nextInside) {
            transitionOffscreenIds.add(sl.doc.id);
            sl.doc.hidden = true;
            sl.placeable.visible = false;
            sl.placeable.renderable = false;
            sl.placeable.initializeLightSource({ deleted: true });
          } else {
            transitionOffscreenIds.delete(sl.doc.id);
          }
        }

        for (const sw of scrollingWalls) {
          const finalC = [
            sw.startC[0] + deltaX,
            sw.startC[1] + deltaY,
            sw.startC[2] + deltaX,
            sw.startC[3] + deltaY
          ];
          const midX = (finalC[0] + finalC[2]) / 2;
          const midY = (finalC[1] + finalC[3]) / 2;
          const nextInside =
            isInside(finalC[0], finalC[1]) ||
            isInside(finalC[2], finalC[3]) ||
            isInside(midX, midY);

          if (!nextInside) {
            transitionOffscreenIds.add(sw.doc.id);
            sw.doc.move = 0;
            sw.doc.sight = 0;
            sw.doc.light = 0;
            sw.doc.sound = 0;
            sw.placeable.visible = false;
            sw.placeable.renderable = false;
          } else {
            transitionOffscreenIds.delete(sw.doc.id);
          }
        }

        await commitScrollingPlaceables(scene, deltaX, deltaY);

        for (const token of canvas.tokens?.placeables ?? []) {
          const offscreen =
            transitionOffscreenIds.has(token.document.id) ||
            Boolean(token.document.getFlag(MODULE_ID, "isOffscreen"));
          if (offscreen) {
            token.initializeSources?.({ deleted: true });
            applyOffscreenVisibility(token);
          } else {
            token.initializeSources?.();
            token.renderFlags?.set({ refreshPosition: true, refreshVisibility: true });
          }
        }

        if (scrollingLights.length) {
          const wasActive = canvas.lighting.active;
          await canvas.lighting.draw();
          if (wasActive) canvas.lighting.activate();
          for (const light of canvas.lighting?.placeables ?? []) {
            const offscreen =
              transitionOffscreenIds.has(light.document.id) ||
              Boolean(light.document.getFlag(MODULE_ID, "isOffscreen"));
            if (offscreen) {
              light.initializeLightSource({ deleted: true });
              applyOffscreenVisibility(light);
            }
          }
        }

        for (const wall of canvas.walls?.placeables ?? []) {
          const offscreen =
            transitionOffscreenIds.has(wall.document.id) ||
            Boolean(wall.document.getFlag(MODULE_ID, "isOffscreen"));
          if (offscreen) {
            applyOffscreenVisibility(wall);
          } else {
            wall.renderFlags?.set({ refreshLine: true, refreshState: true });
          }
        }

        refreshSceneEdges(scene);
        canvas.perception.update({
          initializeLighting: true,
          initializeVision: true,
          refreshLighting: true,
          refreshVision: true
        });
        syncAllOffscreenVisibility();

        const finalize = () => {
          transitionOffscreenIds.clear();
          transitionVisibleIds.clear();
          syncAllOffscreenVisibility();
          cleanupMask();
          resolve();
        };

        if (game.user.isGM) {
          requestAnimationFrame(finalize);
        } else {
          // Attende che arrivi il pacchetto di aggiornamento dal GM sui client giocatori
          setTimeout(finalize, 250);
        }
      }
    };

    activeRafId = requestAnimationFrame(step);
  });
}

/**
 * Legge il percorso dello sfondo dal livello attivo (Foundry v14) senza warning di deprecazione.
 */
function getLevelBackgroundSrc(scene) {
  return (
    canvas.level?.background?.src ??
    scene.levels?.get(scene.initialLevel)?.background?.src ??
    null
  );
}

/**
 * Aggiorna posizioni virtuali e visibilità di Token, Muri e Luci leggendo da _source (solo GM).
 */
async function commitScrollingPlaceables(scene, deltaX, deltaY) {
  if (!game.user.isGM) return;

  const rect = canvas.dimensions.sceneRect;
  const gridSize = scene.grid.size || 100;
  const isInside = (px, py) =>
    px >= rect.x && px <= rect.x + rect.width &&
    py >= rect.y && py <= rect.y + rect.height;

  // 1. TOKEN
  const tokenUpdates = [];
  for (const token of scene.tokens) {
    if (!shouldScrollWithBg(token)) continue;

    const src = token._source ?? token;
    const wasOffscreen = Boolean(token.getFlag(MODULE_ID, "isOffscreen"));
    const basePos = wasOffscreen
      ? (token.getFlag(MODULE_ID, "virtualPos") ?? { x: src.x, y: src.y })
      : { x: src.x, y: src.y };

    const nextX = Math.round(basePos.x + deltaX);
    const nextY = Math.round(basePos.y + deltaY);
    const centerX = nextX + (token.width * gridSize) / 2;
    const centerY = nextY + (token.height * gridSize) / 2;
    const inside = isInside(centerX, centerY);

    const update = {
      _id: token.id,
      [`flags.${MODULE_ID}.virtualPos`]: { x: nextX, y: nextY },
      [`flags.${MODULE_ID}.isOffscreen`]: !inside
    };

    if (inside) {
      update.x = nextX;
      update.y = nextY;
      update.hidden = false;
      if (wasOffscreen) {
        const saved = token.getFlag(MODULE_ID, "savedTokenPerception");
        if (saved) {
          update["sight.enabled"] = saved.sightEnabled;
          update["light.dim"] = saved.lightDim;
          update["light.bright"] = saved.lightBright;
        }
      }
    } else {
      if (!wasOffscreen) {
        update[`flags.${MODULE_ID}.savedTokenPerception`] = {
          sightEnabled: src.sight?.enabled ?? false,
          lightDim: src.light?.dim ?? 0,
          lightBright: src.light?.bright ?? 0
        };
      }
      update.hidden = true;
      update["sight.enabled"] = false;
      update["light.dim"] = 0;
      update["light.bright"] = 0;
    }

    tokenUpdates.push(update);
  }

  // 2. LUCI AMBIENTALI
  const lightUpdates = [];
  for (const light of scene.lights) {
    if (!shouldScrollWithBg(light)) continue;

    const src = light._source ?? light;
    const wasOffscreen = Boolean(light.getFlag(MODULE_ID, "isOffscreen"));
    const basePos = wasOffscreen
      ? (light.getFlag(MODULE_ID, "virtualPos") ?? { x: src.x, y: src.y })
      : { x: src.x, y: src.y };

    const nextX = Math.round(basePos.x + deltaX);
    const nextY = Math.round(basePos.y + deltaY);
    const inside = isInside(nextX, nextY);

    const update = {
      _id: light.id,
      [`flags.${MODULE_ID}.virtualPos`]: { x: nextX, y: nextY },
      [`flags.${MODULE_ID}.isOffscreen`]: !inside
    };

    if (inside) {
      update.x = nextX;
      update.y = nextY;
      update.hidden = false;
    } else {
      update.hidden = true;
    }

    lightUpdates.push(update);
  }

  // 3. MURI
  const wallUpdates = [];
  for (const wall of scene.walls) {
    if (!shouldScrollWithBg(wall)) continue;

    const src = wall._source ?? wall;
    const wasOffscreen = Boolean(wall.getFlag(MODULE_ID, "isOffscreen"));
    const baseC = wasOffscreen
      ? (wall.getFlag(MODULE_ID, "virtualC") ?? src.c)
      : src.c;

    const nextC = [
      Math.round(baseC[0] + deltaX),
      Math.round(baseC[1] + deltaY),
      Math.round(baseC[2] + deltaX),
      Math.round(baseC[3] + deltaY)
    ];

    const midX = (nextC[0] + nextC[2]) / 2;
    const midY = (nextC[1] + nextC[3]) / 2;
    const inside = isInside(nextC[0], nextC[1]) || isInside(nextC[2], nextC[3]) || isInside(midX, midY);

    const update = {
      _id: wall.id,
      [`flags.${MODULE_ID}.virtualC`]: nextC,
      [`flags.${MODULE_ID}.isOffscreen`]: !inside
    };

    if (inside) {
      update.c = nextC;
      if (wasOffscreen) {
        const saved = wall.getFlag(MODULE_ID, "savedWallProps");
        if (saved) {
          update.move = saved.move;
          update.sight = saved.sight;
          update.light = saved.light;
          update.sound = saved.sound;
        }
      }
    } else {
      if (!wasOffscreen) {
        update[`flags.${MODULE_ID}.savedWallProps`] = {
          move: src.move,
          sight: src.sight,
          light: src.light,
          sound: src.sound
        };
      }
      update.move = 0;
      update.sight = 0;
      update.light = 0;
      update.sound = 0;
    }

    wallUpdates.push(update);
  }

  const promises = [];
  if (tokenUpdates.length) {
    promises.push(scene.updateEmbeddedDocuments("Token", tokenUpdates, { animate: false }));
  }
  if (lightUpdates.length) {
    promises.push(scene.updateEmbeddedDocuments("AmbientLight", lightUpdates));
  }
  if (wallUpdates.length) {
    promises.push(scene.updateEmbeddedDocuments("Wall", wallUpdates));
  }

  await Promise.all(promises);
}