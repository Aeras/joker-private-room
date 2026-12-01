import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentActiveGame, getCurrentRoomMembership, leaveWaitingRoom } from "@/services/roomFunctions";
import { durakRoomCommand } from "@/services/durakRoomFunctions";
import { biribaCommand } from "@/services/biribaFunctions";
import { getProjectedGameState, terminateProjectedGame } from "@/services/gameProjectionFunctions";

export type ActiveGameInfo = {
  game: "joker" | "durak" | "biriba";
  gameTitle: string;
  roomCode: string;
  lifecycle: "waiting" | "playing";
  returnUrl: string;
  gameId?: string;
  stateVersion?: number;
};

export type GlobalActiveGameState = {
  loading: boolean;
  active: ActiveGameInfo | null;
  refresh: () => Promise<ActiveGameInfo | null>;
  leave: () => Promise<boolean>;
};

export function useGlobalActiveGame(): GlobalActiveGameState {
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState<ActiveGameInfo | null>(null);

  const refreshSequence = useRef(0);
  const refreshInFlight = useRef<Promise<ActiveGameInfo | null> | null>(null);
  const readMembership = useCallback(async (): Promise<ActiveGameInfo | null> => {
    const sequence = ++refreshSequence.current;
    setLoading(true);
    try {
      const [jokerActive, jokerMembership, durakRes, biribaRes] = await Promise.allSettled([
        getCurrentActiveGame(),
        getCurrentRoomMembership(),
        durakRoomCommand({ data: { action: "membership" } }),
        biribaCommand({ data: { action: "membership" } }),
      ]);

      if (sequence !== refreshSequence.current) return null;

      // 1. Joker active in-progress match
      if (jokerActive.status === "fulfilled" && jokerActive.value.ok && jokerActive.value.activeGame) {
        const ag = jokerActive.value.activeGame;
        const info: ActiveGameInfo = {
          game: "joker",
          gameTitle: "JOKER",
          roomCode: ag.roomCode,
          lifecycle: "playing",
          returnUrl: `/table?code=${ag.roomCode}&gameId=${ag.gameId}`,
          gameId: ag.gameId,
          stateVersion: typeof ag.stateVersion === "number" ? ag.stateVersion : undefined,
        };
        setActive(info);
        setLoading(false);
        return info;
      }

      // 2. Joker waiting lobby
      if (
        jokerMembership.status === "fulfilled" &&
        jokerMembership.value.ok &&
        jokerMembership.value.membership?.lifecycle === "lobby"
      ) {
        const code = jokerMembership.value.membership.code;
        const info: ActiveGameInfo = {
          game: "joker",
          gameTitle: "JOKER",
          roomCode: code,
          lifecycle: "waiting",
          returnUrl: `/lobby?code=${code}`,
        };
        setActive(info);
        setLoading(false);
        return info;
      }

      // 3. Durak active or waiting
      if (
        durakRes.status === "fulfilled" &&
        durakRes.value.ok &&
        "membership" in durakRes.value &&
        durakRes.value.membership &&
        ["waiting", "playing"].includes(durakRes.value.membership.lifecycle)
      ) {
        const m = durakRes.value.membership;
        const info: ActiveGameInfo = {
          game: "durak",
          gameTitle: "DURAK",
          roomCode: m.code,
          lifecycle: m.lifecycle === "playing" ? "playing" : "waiting",
          returnUrl: "/durak",
        };
        setActive(info);
        setLoading(false);
        return info;
      }

      // 4. Biriba active or waiting
      if (
        biribaRes.status === "fulfilled" &&
        biribaRes.value.ok &&
        "membership" in biribaRes.value &&
        biribaRes.value.membership &&
        ["waiting", "playing"].includes(biribaRes.value.membership.lifecycle)
      ) {
        const m = biribaRes.value.membership;
        const info: ActiveGameInfo = {
          game: "biriba",
          gameTitle: "ΜΠΙΡΙΜΠΑ",
          roomCode: m.code,
          lifecycle: m.lifecycle === "playing" ? "playing" : "waiting",
          returnUrl: "/biriba",
        };
        setActive(info);
        setLoading(false);
        return info;
      }

      if ([jokerActive, jokerMembership, durakRes, biribaRes].some(result => result.status === "rejected" || !result.value.ok)) {
        throw new Error("MEMBERSHIP_UNVERIFIED");
      }
      setActive(null);
      setLoading(false);
      return null;
    } catch {
      setLoading(false);
      throw new Error("MEMBERSHIP_UNVERIFIED");
    }
  }, []);

  const refresh = useCallback((): Promise<ActiveGameInfo | null> => {
    if (refreshInFlight.current) return refreshInFlight.current;
    const pending = readMembership().finally(() => { refreshInFlight.current = null; });
    refreshInFlight.current = pending;
    return pending;
  }, [readMembership]);

  const leave = useCallback(async (): Promise<boolean> => {
    if (!active) return false;
    setLoading(true);
    try {
      if (refreshInFlight.current) await refreshInFlight.current.catch(() => null);
      if (active.game === "biriba") {
        const result = await biribaCommand({ data: { action: "leave", code: active.roomCode } });
        if (!result.ok && !["ROOM_NOT_FOUND", "NOT_A_MEMBER"].includes(result.code)) {
          const current = await refresh();
          return !current || current.roomCode !== active.roomCode || current.game !== active.game;
        }
      } else if (active.game === "durak") {
        const result = await durakRoomCommand({ data: { action: "leave", code: active.roomCode } });
        if (!result.ok && !["ROOM_NOT_FOUND", "NOT_A_MEMBER"].includes(result.code)) {
          const current = await refresh();
          return current === null ? false : current.roomCode !== active.roomCode || current.game !== active.game;
        }
      } else if (active.game === "joker") {
        if (active.lifecycle === "waiting") {
          const result = await leaveWaitingRoom({ data: { code: active.roomCode } });
          if (!result.ok) { await refresh(); return false; }
        } else if (active.gameId) {
          let version = typeof active.stateVersion === "number" ? active.stateVersion : 0;
          if (version === 0) {
            try {
              const stateRes = await getProjectedGameState({ data: { gameId: active.gameId } });
              if (stateRes.ok && stateRes.projection) {
                version = stateRes.projection.stateVersion;
              }
            } catch {
              // fallback
            }
          }
          const termRes = await terminateProjectedGame({
            data: {
              gameId: active.gameId,
              actionId: crypto.randomUUID(),
              expectedStateVersion: version,
            },
          });
          if (!termRes.ok && termRes.code === "STALE_STATE" && typeof termRes.currentStateVersion === "number") {
            const retry = await terminateProjectedGame({
              data: {
                gameId: active.gameId,
                actionId: crypto.randomUUID(),
                expectedStateVersion: termRes.currentStateVersion,
              },
            });
            if (!retry.ok) { await refresh(); return false; }
          } else if (!termRes.ok) { await refresh(); return false; }
          try {
            await leaveWaitingRoom({ data: { code: active.roomCode } });
          } catch {
            // Room might already be deleted
          }
        }
      }
      const current = await refresh();
      return !current || current.game !== active.game || current.roomCode !== active.roomCode;
    } catch {
      await refresh().catch(() => null);
      return false;
    }
  }, [active, refresh]);

  useEffect(() => {
    void refresh().catch(() => null);
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    const timer = window.setInterval(onVisible, 5000);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", onVisible); document.removeEventListener("visibilitychange", onVisible); };
  }, [refresh]);

  return { loading, active, refresh, leave };
}
