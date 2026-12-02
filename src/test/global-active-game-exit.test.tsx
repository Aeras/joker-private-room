import { act, renderHook, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalActiveGame } from "@/hooks/useGlobalActiveGame";
const mocks = vi.hoisted(() => ({ active: vi.fn(), member: vi.fn(), durak: vi.fn(), biriba: vi.fn(), leave: vi.fn(), state: vi.fn(), terminate: vi.fn() }));
vi.mock("@/services/roomFunctions", () => ({ getCurrentActiveGame: mocks.active, getCurrentRoomMembership: mocks.member, leaveWaitingRoom: mocks.leave }));
vi.mock("@/services/durakRoomFunctions", () => ({ durakRoomCommand: mocks.durak }));
vi.mock("@/services/biribaFunctions", () => ({ biribaCommand: mocks.biriba }));
vi.mock("@/services/gameProjectionFunctions", () => ({ getProjectedGameState: mocks.state, terminateProjectedGame: mocks.terminate }));
describe("global game membership", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.active.mockResolvedValue({ ok: true, activeGame: null });
    mocks.member.mockResolvedValue({ ok: true, membership: null });
    mocks.durak.mockResolvedValue({ ok: true, membership: null });
    mocks.biriba.mockResolvedValue({ ok: true, membership: null });
  });
  afterEach(cleanup);
  it("does not reserve completed rooms", async () => {
    mocks.durak.mockResolvedValue({ ok: true, membership: { code: "OLD123", lifecycle: "finished" } });
    mocks.biriba.mockResolvedValue({ ok: true, membership: { code: "OLD456", lifecycle: "finished" } });
    const { result } = renderHook(() => useGlobalActiveGame());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.active).toBeNull();
  });
  it("does not claim success when active departure is rejected", async () => {
    mocks.durak.mockImplementation(async ({ data }) => data.action === "leave"
      ? { ok: false, code: "ROOM_ALREADY_STARTED" }
      : { ok: true, membership: { code: "ABC123", lifecycle: "playing" } });
    const { result } = renderHook(() => useGlobalActiveGame());
    await waitFor(() => expect(result.current.active?.roomCode).toBe("ABC123"));
    await act(async () => { expect(await result.current.leave()).toBe(false); });
    expect(result.current.active?.roomCode).toBe("ABC123");
  });
  it("accepts a rejected stale leave only after confirmed completion", async () => {
    mocks.durak.mockResolvedValue({ ok: true, membership: { code: "ABC123", lifecycle: "playing" } });
    const { result } = renderHook(() => useGlobalActiveGame());
    await waitFor(() => expect(result.current.active?.roomCode).toBe("ABC123"));
    mocks.durak.mockResolvedValueOnce({ ok: false, code: "ROOM_ALREADY_STARTED" });
    mocks.durak.mockResolvedValue({ ok: true, membership: null });
    await act(async () => { expect(await result.current.leave()).toBe(true); });
    expect(result.current.active).toBeNull();
  });
  it("preserves confirmed membership when refresh fails", async () => {
    mocks.durak.mockResolvedValue({ ok: true, membership: { code: "ABC123", lifecycle: "waiting" } });
    const { result } = renderHook(() => useGlobalActiveGame());
    await waitFor(() => expect(result.current.active?.roomCode).toBe("ABC123"));
    mocks.durak.mockResolvedValue({ ok: false, code: "SERVICE_UNAVAILABLE" });
    await act(async () => { await expect(result.current.refresh()).rejects.toThrow("MEMBERSHIP_UNVERIFIED"); });
    expect(result.current.active?.roomCode).toBe("ABC123");
  });
});
