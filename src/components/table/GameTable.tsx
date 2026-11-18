import { recordTimingDiagnostic } from "@/lib/timingDiagnostics";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, Maximize, Minimize, Trophy } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { assets } from "@/assets/registry";

import type { GameplayCommand } from "@/domain/gameplayCommands";
import { SEAT_COUNT } from "@/domain/gameConfig";
import type { Room } from "@/domain/players";
import type { LocalLegalAction, PlayerGameProjection } from "@/domain/projection";
import { JButton } from "../joker/JButton";
import { DealerSelectionPresentation } from "./DealerSelectionPresentation";
import { DealPresentation, type DealPresentationStage } from "./DealPresentation";
import { DeclarationPicker } from "./DeclarationPicker";
import { useDeclarationBubbles } from "./useDeclarationBubbles";
import { TrumpChoicePicker } from "./TrumpChoicePicker";
import { JokerChoicePicker } from "./JokerChoicePicker";
import { LocalHandRow } from "./LocalHandRow";
import { projectionContainsPendingCard, type LocalPlayPresentation } from "./localPlayPresentation";
import { dealerSelectionNeedsPresentation } from "./dealerSelectionPresentationModel";
import { SoundToggle } from "./SoundToggle";
import { Scoreboard } from "./Scoreboard";
import { TableSeat, SeatSummary } from "./TableSeat";
import { compactRoundProgress, publicRemainingCardCount } from "./tableDisplayModel";
import { EmojiPicker } from "./EmojiPicker";
import type { LiveTableMessage } from "@/lib/liveTableMessages";
import { TableSurface } from "./TableSurface";
import { TableUtilityMenu } from "./TableUtilityMenu";
import { TrickPresentation } from "./TrickPresentation";
import { TrumpIndicator, trumpAnnouncementLabel } from "./TrumpIndicator";
import { NineCardTrumpFlight } from "./NineCardTrumpFlight";
import { useTableGeometry, type CardReleaseRect } from "./useTableGeometry";
import { useCriticalCardArtwork } from "./useCriticalCardArtwork";

type Pos = 0 | 1 | 2 | 3;
type OrientationLock = ScreenOrientation & { lock?: (orientation: "landscape") => Promise<void> };
const HAND_REVEAL_MS = 950;
const PRESENTATION_ACK_DELAY_MS = 40;
const TRUMP_ANNOUNCEMENT_MS = 3_000;

function legalAction<T extends LocalLegalAction["type"]>(projection: PlayerGameProjection, type: T): Extract<LocalLegalAction, { type: T }> | undefined {
  return projection.local.legalActions.find((action) => action.type === type) as Extract<LocalLegalAction, { type: T }> | undefined;
}


function formatSeatChatBubble(messages: LiveTableMessage[], senderSeat: number, room: Room): string | undefined {
  const message = messages.filter(m => m.fromSeat === senderSeat).at(-1);
  if (!message) return undefined;
  if (message.to === "all") return message.text;
  const occupant = room.seats[message.to]?.occupant;
  const recipient = occupant?.type === "human" ? occupant.player.displayName
    : occupant?.type === "bot" ? occupant.bot.displayName
    : `θέση ${message.to + 1}`;
  return `Προς ${recipient}: ${message.text}`;
}

export function GameTable({ room, projection, busy, error, onCommand, onReclaim, onEndGame, onNineCardPresentationComplete, onTurnPresentationComplete, emojiBySeat, onEmojiSend, emojiBusy, chatMessages = [] }: {
  room: Room;
  projection: PlayerGameProjection;
  emojiBySeat?: Record<number, string>;
  chatMessages?: LiveTableMessage[];
  onEmojiSend?: (slug: string) => void;
  emojiBusy?: boolean;
  busy: boolean;
  error: string | null;
  onCommand: (command: GameplayCommand) => Promise<PlayerGameProjection | null>;
  onReclaim: () => Promise<void>;
  onEndGame: () => Promise<boolean>;
  onTurnPresentationComplete?: (token: number) => Promise<boolean>;
  onNineCardPresentationComplete: (stage: DealPresentationStage, dealNumber: number) => Promise<PlayerGameProjection | null>;
}) {
  const latestProjection = useRef(projection);
  latestProjection.current = projection;
  const scorePresentationActive = useRef(false);
  const displayedGameId = useRef(projection.gameId);
  const [displayedScore, setDisplayedScore] = useState<Pick<PlayerGameProjection["score"], "tricksTaken" | "cumulativeTotals"> & { declarations: (number | null)[]; dealNumber: number }>(() => ({
    declarations: [...projection.declarations.values],
    dealNumber: projection.progression.dealNumber,
    tricksTaken: [...projection.score.tricksTaken],
    cumulativeTotals: [...projection.score.cumulativeTotals],
  }));
  const refreshDisplayedScore = useCallback(() => {
    const current = latestProjection.current;
    const score = current.score;
    setDisplayedScore(previous =>
      previous.dealNumber === current.progression.dealNumber &&
      previous.declarations.every((value, seat) => value === current.declarations.values[seat]) &&
      previous.tricksTaken.every((value, seat) => value === score.tricksTaken[seat]) &&
      previous.cumulativeTotals.every((value, seat) => value === score.cumulativeTotals[seat])
        ? previous
        : { dealNumber: current.progression.dealNumber, declarations: [...current.declarations.values], tricksTaken: [...score.tricksTaken], cumulativeTotals: [...score.cumulativeTotals] });
  }, []);
  const trackScorePresentation = useCallback((active: boolean) => {
    scorePresentationActive.current = active;
    if (!active) refreshDisplayedScore();
  }, [refreshDisplayedScore]);
  useEffect(() => {
    const newGame = displayedGameId.current !== projection.gameId;
    displayedGameId.current = projection.gameId;
    if (newGame || !scorePresentationActive.current) refreshDisplayedScore();
  }, [projection, refreshDisplayedScore]);
  const trumpCardRef = useRef<HTMLDivElement>(null);
  const [placedTrumpKey, setPlacedTrumpKey] = useState<string | null>(null);
  const tableRootRef = useRef<HTMLDivElement>(null);
  const playSubmissionLock = useRef(false);
  const handRevealTimer = useRef<number | null>(null);
  const trumpAnnouncementTimer = useRef<number | null>(null);
  const revealedHands = useRef(new Set<string>());
  const announcedTrumpKeys = useRef(new Set<string>());
  const tableGeometry = useTableGeometry(`${projection.progression.phase}:${projection.cards.completedTricks.length}:${projection.cards.currentTrick.length}`);
  const localSeat = projection.viewerSeat;
  const [scoreOpen, setScoreOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [portrait, setPortrait] = useState(false);
  const [submittingCardId, setSubmittingCardId] = useState<string | null>(null);
  const [pendingDeclarationValue, setPendingDeclarationValue] = useState<number | null>(null);
  const declarationBubbles = useDeclarationBubbles(projection, pendingDeclarationValue);
  const [localPlayPresentation, setLocalPlayPresentation] = useState<LocalPlayPresentation | null>(null);
  const [dealerIntroActive, setDealerIntroActive] = useState(() => dealerSelectionNeedsPresentation(projection));
  const [trickPresentationBusy, setTrickPresentationBusy] = useState(false);
  const [dealSettling, setDealSettling] = useState(false);
  const [dealPresentationActive, setDealPresentationActive] = useState(false);
  const [pendingPresentationAck, setPendingPresentationAck] = useState<{ stage: DealPresentationStage; dealNumber: number } | null>(null);
  const [handRevealActive, setHandRevealActive] = useState(false);
  const [trumpAnnouncement, setTrumpAnnouncement] = useState<string | null>(null);
  const ownArtworkSettled = useCriticalCardArtwork(projection.cards.ownHandVisible
    ? [assets.cardBack, ...projection.cards.ownHand.map(card => assets.cardFace(card))]
    : []);
  const authoritativeDealPresentationActive =
    projection.progression.phase === "DEAL_SETUP" ||
    projection.progression.phase === "DEAL_PRESENTATION" ||
    projection.progression.phase === "NINE_CARD_INITIAL_DEAL_ALL_SEATS" ||
    projection.progression.phase === "NINE_CARD_REMAINING_DEAL";
  const startupPresentationActive = dealerIntroActive || dealPresentationActive || authoritativeDealPresentationActive;
  const interactionPresentationActive = startupPresentationActive || handRevealActive || trickPresentationBusy || !ownArtworkSettled;
  const completeVisibleTurn = useCallback(async (token: number) => {
    if (startupPresentationActive || handRevealActive || !ownArtworkSettled || portrait || !tableGeometry.geometry || localPlayPresentation) return false;
    return onTurnPresentationComplete ? onTurnPresentationComplete(token) : false;
  }, [startupPresentationActive, handRevealActive, ownArtworkSettled, portrait, tableGeometry.geometry, localPlayPresentation, onTurnPresentationComplete]);
  const clearLocalFlight = useCallback(() => setLocalPlayPresentation(null), []);

  const names = room.seats.map((seat) => seat.occupant.type === "human" ? seat.occupant.player.displayName : seat.occupant.type === "bot" ? seat.occupant.bot.displayName : `Θέση ${seat.index + 1}`);
  const playAction = legalAction(projection, "play_card");
  const declarationAction = legalAction(projection, "declare");
  const trumpAction = legalAction(projection, "choose_trump");
  const jokerAction = legalAction(projection, "choose_joker_semantic");
  const reclaimAvailable = projection.lifecycle === "active" && projection.local.reclaimAvailable;
  const declarationValues = declarationAction ? Array.from({ length: 10 }, (_, value) => value) : [];
  const viewerOccupant = room.seats[localSeat]?.occupant;
  const isHost = viewerOccupant?.type === "human" && viewerOccupant.player.id === room.hostId;
  const handAuthorityKey = [projection.gameId, projection.stateVersion, projection.progression.phase, projection.progression.currentActorSeat ?? "none", playAction?.cardIds.join(",") ?? "none", projection.cards.ownHand.map((card) => card.id).join(",")].join(":");
  const nameAt = (seat: number) => names[seat] ?? `Θέση ${seat + 1}`;
  const seatAt = (pos: Pos) => ((localSeat + pos) % SEAT_COUNT) as Pos;

  const beginHandReveal = useCallback(() => {
    if (!ownArtworkSettled || !projection.cards.ownHandVisible || projection.cards.ownHand.length === 0) return;
    if (projection.progression.phase !== "DECLARATION" && projection.progression.phase !== "NINE_CARD_TRUMP_CHOICE" && projection.progression.phase !== "DEAL_PRESENTATION" && projection.progression.phase !== "NINE_CARD_INITIAL_DEAL_ALL_SEATS" && projection.progression.phase !== "NINE_CARD_REMAINING_DEAL") return;
    const key = `${projection.gameId}:${projection.progression.dealNumber}:${projection.cards.ownHand.length}`;
    if (revealedHands.current.has(key)) return;
    revealedHands.current.add(key);
    if (handRevealTimer.current != null) window.clearTimeout(handRevealTimer.current);
    setHandRevealActive(true);
    handRevealTimer.current = window.setTimeout(() => {
      handRevealTimer.current = null;
      setHandRevealActive(false);
    }, HAND_REVEAL_MS);
  }, [ownArtworkSettled, projection.cards.ownHand, projection.cards.ownHandVisible, projection.gameId, projection.progression.dealNumber, projection.progression.phase]);

  useEffect(() => () => {
    if (handRevealTimer.current != null) window.clearTimeout(handRevealTimer.current);
    if (trumpAnnouncementTimer.current != null) window.clearTimeout(trumpAnnouncementTimer.current);
  }, []);
  useEffect(() => {
    const update = () => setPortrait(window.innerHeight > window.innerWidth);
    update(); window.addEventListener("resize", update); window.addEventListener("orientationchange", update);
    return () => { window.removeEventListener("resize", update); window.removeEventListener("orientationchange", update); };
  }, []);
  useEffect(() => { const change = () => setFullscreen(Boolean(document.fullscreenElement)); document.addEventListener("fullscreenchange", change); return () => document.removeEventListener("fullscreenchange", change); }, []);
  useEffect(() => { if (!declarationAction || projection.declarations.values[localSeat] === pendingDeclarationValue) setPendingDeclarationValue(null); }, [projection.stateVersion, projection.declarations.values, localSeat, pendingDeclarationValue, declarationAction]);
  useEffect(() => { setDealerIntroActive(dealerSelectionNeedsPresentation(projection)); }, [projection.gameId, projection.initialDealerSelection?.status === "resolved" ? projection.initialDealerSelection.resolvedAtStateVersion : null]);
  useEffect(() => {
    if (startupPresentationActive && !dealSettling) return;
    beginHandReveal();
  }, [beginHandReveal, startupPresentationActive, dealSettling, projection.stateVersion]);
  useEffect(() => {
    if (projection.progression.phase !== "NINE_CARD_REMAINING_DEAL" || projection.trump.status !== "resolved") return;
    const label = trumpAnnouncementLabel(projection.trump);
    if (!label) return;
    const key = `${projection.gameId}:${projection.progression.dealNumber}:${projection.trump.suit ?? "none"}`;
    if (announcedTrumpKeys.current.has(key)) return;
    announcedTrumpKeys.current.add(key);
    if (trumpAnnouncementTimer.current != null) window.clearTimeout(trumpAnnouncementTimer.current);
    setTrumpAnnouncement(label);
    trumpAnnouncementTimer.current = window.setTimeout(() => {
      trumpAnnouncementTimer.current = null;
      setTrumpAnnouncement(null);
    }, TRUMP_ANNOUNCEMENT_MS);
  }, [projection.gameId, projection.progression.dealNumber, projection.progression.phase, projection.trump]);

  const [uncertainPlay, setUncertainPlay] = useState<string | null>(null);
  useEffect(() => {
    setLocalPlayPresentation(current => {
      if (!current || current.status !== "submitted" || projection.gameId !== current.gameId || projection.stateVersion <= current.sourceStateVersion) return current;
      const sameDeal = projection.progression.dealNumber === current.dealNumber;
      const confirmed = projectionContainsPendingCard(current, sameDeal ? projection.cards.currentTrick : [], [...(sameDeal ? projection.cards.completedTricks : []), ...(projection.cards.presentationTail ?? []).filter(trick => trick.dealNumber === current.dealNumber)]);
      if (confirmed) return { ...current, status: "accepted", acceptedStateVersion: projection.stateVersion };
      // Transport loss alone is ambiguous; reject only when a newer canonical
      // snapshot still contains the card in the player's hand.
      if (uncertainPlay === current.cardId && sameDeal && projection.cards.ownHand.some(card => card.id === current.cardId)) return { ...current, status: "rejected" };
      return current;
    });
  }, [projection, uncertainPlay]);

  const [jokerIntent, setJokerIntent] = useState<{ cardId: string; releaseRect: CardReleaseRect; options: NonNullable<Extract<LocalLegalAction, { type: "play_card" }>["jokerOptions"]>; gameId: string; dealNumber: number; stateVersion: number } | null>(null);
  useEffect(() => {
    if (jokerIntent && (projection.gameId !== jokerIntent.gameId || projection.progression.dealNumber !== jokerIntent.dealNumber || projection.stateVersion !== jokerIntent.stateVersion)) setJokerIntent(null);
  }, [jokerIntent, projection.gameId, projection.progression.dealNumber, projection.stateVersion]);
  const commitCard = async (cardId: string, releaseRect: CardReleaseRect, jokerSemantic?: Extract<GameplayCommand, { type: "choose_joker_semantic" }>["semantic"]) => {
    if (!playAction?.cardIds.includes(cardId) || (!jokerSemantic && (busy || interactionPresentationActive)) || localPlayPresentation || playSubmissionLock.current) return;
    const card = projection.cards.ownHand.find((candidate) => candidate.id === cardId); if (!card) return;
    if (card.kind === "joker" && !jokerSemantic) {
      if (playAction.jokerOptions?.length) setJokerIntent({ cardId, releaseRect, options: playAction.jokerOptions, gameId: projection.gameId, dealNumber: projection.progression.dealNumber, stateVersion: projection.stateVersion });
      return;
    }
    recordTimingDiagnostic("local_play_input", { stateVersion: projection.stateVersion, cardId, jokerChoice: Boolean(jokerSemantic) });
    playSubmissionLock.current = true; setSubmittingCardId(cardId);
    const geometryEpoch = tableGeometry.geometry?.epoch ?? 0;
    const presentation: LocalPlayPresentation | null = tableGeometry.geometry ? { gameId: projection.gameId, dealNumber: projection.progression.dealNumber, card, cardId, actorSeat: localSeat, sourceStateVersion: projection.stateVersion, acceptedStateVersion: null, geometryEpoch, releaseRect, status: "submitted", ...(jokerSemantic ? { jokerSemantic } : {}) } : null;
    setUncertainPlay(null);
    // Mount the chosen Joker's flight before command transport/serialization.
    // Acceptance still never owns motion timing.
    if (jokerSemantic) flushSync(() => setLocalPlayPresentation(presentation));
    else setLocalPlayPresentation(presentation);
    try {
      const response = jokerSemantic ? await onCommand({ type: "play_card", cardId, jokerSemantic }) : await onCommand({ type: "play_card", cardId });
      const polled = latestProjection.current;
      const authoritative = response && response.stateVersion >= polled.stateVersion ? response : polled;
      const sameDeal = authoritative?.progression.dealNumber === presentation?.dealNumber;
      const visibleInTricks = authoritative && presentation && projectionContainsPendingCard(presentation, sameDeal ? authoritative.cards.currentTrick : [], [...(sameDeal ? authoritative.cards.completedTricks : []), ...(authoritative.cards.presentationTail ?? []).filter(trick => trick.dealNumber === presentation.dealNumber)]);
      // A confirmed command may be followed by several bot moves before its
      // projection reaches the browser. The card leaving this deal's hand is
      // authoritative evidence even after the original trick is pruned.
      const removedFromHand = response != null && sameDeal && authoritative != null && !authoritative.cards.ownHand.some(candidate => candidate.id === cardId);
      if (!authoritative || !presentation || authoritative.gameId !== presentation.gameId || authoritative.progression.dealNumber < presentation.dealNumber || authoritative.stateVersion <= presentation.sourceStateVersion || (!visibleInTricks && !removedFromHand)) {
        setLocalPlayPresentation((current) => current && current.cardId === cardId && current.status === "submitted" ? { ...current, status: "rejected" } : current); return;
      }
      setLocalPlayPresentation((current) => current && current.cardId === cardId && current.sourceStateVersion === presentation.sourceStateVersion ? { ...current, status: "accepted", acceptedStateVersion: authoritative.stateVersion } : current);
    } catch {
      setUncertainPlay(cardId);
    } finally { playSubmissionLock.current = false; setSubmittingCardId(null); }
  };
  const dismissJokerIntent = useCallback(() => setJokerIntent(null), []);
  const [pendingJokerChoice, setPendingJokerChoice] = useState<{ cardId: string; semantic: Extract<GameplayCommand, { type: "choose_joker_semantic" }>["semantic"] } | null>(null);
  const jokerChoiceLock = useRef(false);
  const submitJokerChoice = async (semantic: Extract<GameplayCommand, { type: "choose_joker_semantic" }>["semantic"]) => {
    if (jokerIntent) {
      if (jokerChoiceLock.current) return;
      const intent = jokerIntent;
      jokerChoiceLock.current = true;
      setJokerIntent(null);
      setPendingJokerChoice({ cardId: intent.cardId, semantic });
      // The drag has returned to the hand while the chooser was open. Measure
      // that current surface rather than launching from the old release point.
      const handCard = Array.from(document.querySelectorAll<HTMLElement>("[data-hand-layout-card]")).find(element => element.dataset["handLayoutCard"] === intent.cardId);
      const rect = handCard?.getBoundingClientRect();
      const release = rect && rect.width > 0 ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height, cardWidth: handCard!.offsetWidth || rect.width, rotation: 0 } : intent.releaseRect;
      try { await commitCard(intent.cardId, release, semantic); }
      finally { jokerChoiceLock.current = false; setPendingJokerChoice(null); }
      return;
    }
    if (jokerChoiceLock.current || !jokerAction) return;
    const play = projection.cards.currentTrick.find(play => play.seatIndex === localSeat && play.card.kind === "joker");
    if (!play) return;
    jokerChoiceLock.current = true;
    setPendingJokerChoice({ cardId: play.card.id, semantic });
    try { await onCommand({ type: "choose_joker_semantic", semantic }); }
    catch { /* Reopen the choices after a failed request. */ }
    finally { jokerChoiceLock.current = false; setPendingJokerChoice(null); }
  };
  const submitDeclaration = async (value: number) => {
    if (!declarationAction?.values.includes(value) || pendingDeclarationValue != null || busy) return;
    setPendingDeclarationValue(value);
    try {
      const result = await onCommand({ type: "declare", value });
      if (!result) setPendingDeclarationValue(null);
    } catch {
      setPendingDeclarationValue(null);
    }
  };
  const handleDealPresentationComplete = useCallback((stage: DealPresentationStage) => {
    if (stage === "full" && projection.progression.phase !== "DEAL_PRESENTATION") return;
    setPendingPresentationAck({ stage, dealNumber: projection.progression.dealNumber });
  }, [projection.progression.dealNumber, projection.progression.phase]);
  useEffect(() => {
    if (!pendingPresentationAck || !ownArtworkSettled || handRevealActive || dealPresentationActive) return;
    let timer: number | undefined;
    const schedule = () => {
      if (timer != null) window.clearTimeout(timer);
      if (document.visibilityState === "hidden" || window.innerHeight > window.innerWidth) return;
      timer = window.setTimeout(() => {
        void onNineCardPresentationComplete(pendingPresentationAck.stage, pendingPresentationAck.dealNumber);
        setPendingPresentationAck(null);
      }, PRESENTATION_ACK_DELAY_MS);
    };
    schedule(); document.addEventListener("visibilitychange", schedule); window.addEventListener("focus", schedule); window.addEventListener("orientationchange", schedule);
    return () => { if (timer != null) window.clearTimeout(timer); document.removeEventListener("visibilitychange", schedule); window.removeEventListener("focus", schedule); window.removeEventListener("orientationchange", schedule); };
  }, [pendingPresentationAck, onNineCardPresentationComplete, ownArtworkSettled, handRevealActive, dealPresentationActive]);
  const toggleFullscreen = async () => {
    const root = document.getElementById("table-fullscreen-root") ?? tableRootRef.current;
    if (!document.fullscreenElement && !root?.requestFullscreen) {
      window.alert("Στο iPhone PWA η πλήρης οθόνη ελέγχεται από το iOS.");
      return;
    }
    try {
      if (!document.fullscreenElement) { await root?.requestFullscreen(); const orientation = screen.orientation as OrientationLock; await orientation.lock?.("landscape").catch(() => undefined); }
      else await document.exitFullscreen();
    } catch { window.alert("Η πλήρης οθόνη δεν υποστηρίζεται σε αυτή την προβολή."); }
  };

  const countdownPhase = projection.progression.phase === "CARD_PLAY" || projection.progression.phase === "JOKER_DECISION";
  // Once the entrance starts, keep opponent hands mounted until the next deal.
  // Otherwise the reveal timer briefly hides them while the deal barrier is still active.
  const remoteHandsRevealed = handRevealActive || revealedHands.current.has(`${projection.gameId}:${projection.progression.dealNumber}:${projection.cards.ownHand.length}`);
  const seatBlock = (pos: Pos, orientation: "horizontal" | "vertical", summaryOnly = false) => {
    const seat = seatAt(pos); const roomSeat = room.seats[seat]; if (!roomSeat) return null;
    const publicDeadline = projection.timing?.currentHumanDeadline ?? projection.local.humanDeadline;
    const isActor = !interactionPresentationActive && projection.progression.currentActorSeat === seat;
    const stats = { totalScore: displayedScore.cumulativeTotals[seat], declaration: displayedScore.dealNumber !== projection.progression.dealNumber ? displayedScore.declarations[seat] ?? null : startupPresentationActive ? null : pos === 0 ? pendingDeclarationValue ?? displayedScore.declarations[seat] ?? null : displayedScore.declarations[seat] ?? null, tricksTaken: displayedScore.tricksTaken[seat], isDealer: !dealerIntroActive && projection.progression.dealerSeat === seat, isActive: isActor, cardCount: startupPresentationActive && !remoteHandsRevealed ? 0 : publicRemainingCardCount(projection, seat), humanDeadline: isActor && countdownPhase ? publicDeadline : null, isTemporarilyControlled: projection.seats[seat].owner.type === "human" && projection.seats[seat].controller === "temporary_bot" };
    if (summaryOnly) return <SeatSummary seat={roomSeat} stats={stats} local />;
    return <TableSeat seat={roomSeat} reactionEmoji={emojiBySeat?.[seat]}
      declarationBubble={declarationBubbles[seat]?.value}
      chatMessage={formatSeatChatBubble(chatMessages, seat, room)}
      chatSide={pos === 3 ? "left" : pos === 2 ? "above" : "right"}
      orientation={orientation} infoLayout={pos === 2 ? "left" : "below"} showCards={remoteHandsRevealed || (!startupPresentationActive && projection.progression.phase !== "NINE_CARD_TRUMP_CHOICE")} entrance={handRevealActive} visualSeat={pos} local={pos === 0} stats={stats} />;
  };

  const forcedEnd = projection.termination?.kind === "host_ended";
  const finalRows = projection.lifecycle === "complete" && !forcedEnd ? projection.score.finalPlacements.map((placement, seat) => ({ seat, placement, score: projection.score.cumulativeTotals[seat] ?? 0 })).sort((a, b) => (a.placement ?? 99) - (b.placement ?? 99) || b.score - a.score) : [];
  const handPresented = !startupPresentationActive || (!dealerIntroActive && (dealSettling || (!dealPresentationActive && revealedHands.current.has(`${projection.gameId}:${projection.progression.dealNumber}:${projection.cards.ownHand.length}`))));
  const chooserSeat = (projection.trump.status === "resolved" ? (projection.trump.chooserSeat ?? projection.progression.firstDeclarerSeat) : projection.trump.chooserSeat) ?? projection.progression.firstDeclarerSeat ?? 0;
  const chooserPos = ((chooserSeat - localSeat + SEAT_COUNT) % SEAT_COUNT) as Pos;
  const nineCardTrumpKey = `${projection.gameId}:${projection.progression.dealNumber}:nine-trump`;
  const isNineCardDeal = projection.cards.exposedTrumpCard == null && projection.trump.status === "resolved";
  const showTrumpIndicator = (!startupPresentationActive || (isNineCardDeal ? placedTrumpKey === nineCardTrumpKey : placedTrumpKey === `${projection.gameId}:${projection.progression.dealNumber}`)) && (projection.cards.exposedTrumpCard != null || projection.trump.status === "resolved");

  return <div ref={tableRootRef} className="joker-room relative h-dvh w-full overflow-hidden supports-[overflow:clip]:overflow-clip bg-[#090b09]">
    <TableSurface />
    <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/5 via-transparent to-black/15" />
    {portrait && <div className="absolute inset-0 z-[100] flex items-center justify-center bg-background/95 px-8 text-center backdrop-blur-sm"><div className="max-w-sm rounded-3xl border border-primary/35 bg-card/95 p-6 shadow-2xl"><div className="mb-3 text-4xl">↻</div><div className="font-display text-xl text-primary">Γύρισε τη συσκευή οριζόντια</div><p className="mt-2 text-sm text-muted-foreground">Το τραπέζι είναι σχεδιασμένο για landscape προβολή.</p><JButton className="mt-5" variant="outlineGold" onClick={toggleFullscreen}><Maximize className="h-4 w-4" /> Πλήρης οθόνη</JButton></div></div>}
    <header className="joker-table-header absolute inset-x-0 top-0 z-50 flex items-center gap-1 pl-[max(.35rem,env(safe-area-inset-left))] pr-[max(.75rem,env(safe-area-inset-right))] pt-[max(.75rem,env(safe-area-inset-top))]">
      <Link to="/lobby" search={{ code: room.code }} aria-label="Πίσω" className="flex h-8 w-8 items-center justify-center rounded-lg bg-black/60 text-white/75 backdrop-blur"><ArrowLeft className="h-4 w-4" /></Link>
      <div aria-label={compactRoundProgress(projection.progression.dealNumber)} className="ml-1 max-w-[28vw] truncate rounded-lg bg-black/60 px-2 py-1 text-xs text-white/75 backdrop-blur">{compactRoundProgress(projection.progression.dealNumber)}</div>
      <div className="ml-auto flex items-center gap-1"><TableUtilityMenu isHost={isHost} disabled={(busy && projection.lifecycle !== "starting") || projection.lifecycle === "complete"} onEndGame={onEndGame} /><SoundToggle /><JButton variant="outlineGold" size="sm" className="h-11 w-11 min-w-11 touch-manipulation px-0 bg-black/60 rounded-xl" onClick={toggleFullscreen} aria-label={fullscreen ? "Έξοδος από πλήρη οθόνη" : "Πλήρης οθόνη"}>{fullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}</JButton></div>
    </header>
    <main className="absolute inset-x-[5vw] top-[10vh] bottom-[27vh]"><div ref={tableGeometry.feltRef} className="relative h-full w-full"><div ref={tableGeometry.topSeatRef} className="joker-remote-seat joker-remote-seat-top">{seatBlock(2, "horizontal")}</div><div ref={tableGeometry.leftSeatRef} className="joker-remote-seat joker-remote-seat-left">{seatBlock(1, "vertical")}</div><div ref={tableGeometry.rightSeatRef} className="joker-remote-seat joker-remote-seat-right">{seatBlock(3, "vertical")}</div><DealerSelectionPresentation projection={projection} geometry={tableGeometry.geometry} onActiveChange={setDealerIntroActive} />{<TrickPresentation key={projection.gameId} projection={projection} geometry={tableGeometry.geometry} localPlayPresentation={localPlayPresentation} pendingJokerChoice={pendingJokerChoice} onLocalFlightSettled={clearLocalFlight} onBusyChange={setTrickPresentationBusy} onScorePresentationActiveChange={trackScorePresentation} onCollectionComplete={refreshDisplayedScore} onPresentationReady={completeVisibleTurn} />}</div></main>
    {!interactionPresentationActive && trumpAction && <TrumpChoicePicker suits={trumpAction.suits} busy={busy} onSelect={(suit) => void onCommand({ type: "choose_trump", suit })} />}
    {projection.progression.phase === "NINE_CARD_REMAINING_DEAL" && isNineCardDeal && placedTrumpKey !== nineCardTrumpKey && (
      <NineCardTrumpFlight
        key={nineCardTrumpKey}
        suit={projection.trump.suit}
        chooserPos={chooserPos}
        geometry={tableGeometry.geometry}
        targetRef={trumpCardRef}
        onPlaced={() => setPlacedTrumpKey(nineCardTrumpKey)}
      />
    )}
    {(projection.cards.exposedTrumpCard != null || projection.trump.status === "resolved") && <div style={{ visibility: showTrumpIndicator ? "visible" : "hidden" }} className="joker-trump-indicator pointer-events-none absolute left-[72%] top-[5vh] z-30 -translate-x-1/2 [--card-w:var(--desktop-trump-card-w,clamp(4.8rem,9.8vw,7.6rem))]"><div ref={trumpCardRef} className="w-fit"><TrumpIndicator trump={projection.trump} exposedTrumpCard={projection.cards.exposedTrumpCard} /></div></div>}
    {trumpAnnouncement && <div className="pointer-events-none absolute left-1/2 top-1/2 z-[65] -translate-x-1/2 -translate-y-[4.8rem] rounded-xl border border-primary/55 bg-black/90 px-5 py-2.5 text-center text-base font-semibold text-white shadow-2xl backdrop-blur" role="status" aria-live="polite" data-trump-announcement>{trumpAnnouncement}</div>}
    <DealPresentation projection={projection} trumpTargetRef={trumpCardRef} onTrumpPlaced={setPlacedTrumpKey} geometry={tableGeometry.geometry} paused={dealerIntroActive || trickPresentationBusy} onActiveChange={setDealPresentationActive} onSettlingChange={setDealSettling} onPresentationComplete={handleDealPresentationComplete} />
    <footer className="absolute inset-x-0 bottom-[max(.15rem,env(safe-area-inset-bottom))] z-40 flex flex-col items-center">
      {error && <div className="mb-1 rounded-lg bg-black/80 px-3 py-1 text-xs text-negative">{error}</div>}
      {!interactionPresentationActive && declarationAction && pendingDeclarationValue == null && <div className="relative top-5 animate-in slide-in-from-bottom-2 fade-in duration-200"><DeclarationPicker values={declarationValues} legalValues={declarationAction.values} busy={busy} onSelect={(value) => void submitDeclaration(value)} /></div>}
      {!startupPresentationActive && !handRevealActive && ownArtworkSettled && projection.seats[localSeat].controller === "human" && (jokerIntent || jokerAction) && !pendingJokerChoice && <JokerChoicePicker options={jokerIntent?.options ?? jokerAction!.options} busy={false} trumpSuit={projection.trump.status === "resolved" ? projection.trump.suit : null} onSelect={(semantic) => void submitJokerChoice(semantic)} onDismiss={jokerIntent ? dismissJokerIntent : undefined} />}
      {reclaimAvailable && <JButton className="mb-2" variant="outlineGold" size="sm" disabled={busy} onClick={onReclaim}>Πάρε ξανά τον έλεγχο</JButton>}
      <LocalHandRow summary={seatBlock(0, "horizontal", true)} cards={handPresented ? projection.cards.ownHand : []} visible={handPresented && projection.cards.ownHandVisible && ownArtworkSettled} legalCardIds={interactionPresentationActive ? [] : playAction?.cardIds ?? []} blocked={interactionPresentationActive || busy || Boolean(submittingCardId) || Boolean(jokerIntent)} pendingCardId={startupPresentationActive ? null : localPlayPresentation?.cardId ?? null} authorityKey={handAuthorityKey} presentationScope={`${projection.gameId}:${projection.progression.dealNumber}`} geometry={tableGeometry.geometry} revealing={handRevealActive} onCommit={commitCard} />
      <div ref={tableGeometry.localSeatRef} className="absolute bottom-0 left-[max(.65rem,env(safe-area-inset-left))]">{seatBlock(0, "horizontal")}</div>
    </footer>
    {projection.lifecycle === "complete" && (forcedEnd || !trickPresentationBusy) && <div className="absolute inset-0 z-[90] flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"><div className="w-full max-w-md rounded-3xl border border-primary/40 bg-card/95 p-6 text-center shadow-2xl"><h2 className="font-display text-2xl text-primary">{forcedEnd ? "Η παρτίδα τερματίστηκε" : "Τελικό αποτέλεσμα"}</h2>{forcedEnd ? <p className="mt-3 text-sm text-white/70">Ο host τερμάτισε την παρτίδα. Όλοι οι παίκτες έχουν αποδεσμευτεί.</p> : <div className="mt-4 space-y-2">{finalRows.map((row) => <div key={row.seat} className="flex items-center justify-between rounded-xl bg-secondary/70 px-4 py-2"><span>{row.placement}η θέση · {nameAt(row.seat)}</span><strong className="tabular-nums">{row.score}</strong></div>)}</div>}<div className="mt-5 flex justify-center gap-2">{!forcedEnd && <JButton variant="outlineGold" onClick={() => setScoreOpen(true)}>Αναλυτικό σκορ</JButton>}<Link to="/" className="inline-flex h-11 items-center justify-center rounded-xl bg-primary px-5 text-sm font-medium text-primary-foreground">Αρχική</Link></div></div></div>}
    {onEmojiSend && projection.lifecycle === "active" && room.seats[localSeat]?.occupant.type === "human" && (
      <EmojiPicker open={emojiOpen} onToggle={() => setEmojiOpen(v => !v)}
        busy={Boolean(emojiBusy)} onSelect={slug => { setEmojiOpen(false); onEmojiSend(slug); }} />
    )}
    <div className={`absolute bottom-[max(.75rem,env(safe-area-inset-bottom))] ${onEmojiSend && projection.lifecycle === "active" && room.seats[localSeat]?.occupant.type === "human" ? "right-[calc(max(.75rem,env(safe-area-inset-right))+6rem)]" : "right-[calc(max(.75rem,env(safe-area-inset-right))+3rem)]"} z-[75]`}>
      <JButton
        type="button"
        variant="outlineGold"
        size="sm"
        onClick={() => setScoreOpen(true)}
        aria-label="Σκορ"
        title="Πίνακας σκορ"
        className="h-11 w-11 min-w-11 touch-manipulation px-0 bg-black/60 rounded-xl"
      >
        <Trophy className="h-4 w-4" />
      </JButton>
    </div>
    <div className="relative z-[120]"><Scoreboard open={scoreOpen} onClose={() => setScoreOpen(false)} playerNames={names} projection={projection} /></div>
  </div>;
}
