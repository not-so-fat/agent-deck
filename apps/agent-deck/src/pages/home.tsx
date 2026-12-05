import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Service, Deck, Credential, Playbook } from "@agent-deck/shared";
import {
  toCollectionWarningsView,
  type CollectionWarningsPayload,
} from "@/lib/collection-warnings";
import {
  buildCardUsageLookup,
  cardUsageKey,
  useCardUsage,
} from "@/lib/card-usage";
import {
  buildDefaultOrderedCollection,
  sortCollectionItems,
  type CollectionSortItem,
  type CollectionSortMode,
} from "@/lib/collection-sort";
import CardComponent from "@/components/card-component";
import { createServiceCardClickHandler } from "@/lib/google-card-reconnect";
import CredentialCardComponent from "@/components/credential-card-component";
import PlaybookCardComponent from "@/components/playbook-card-component";
import DeckBuilder from "@/components/deck-builder";
import { DECK_INSTRUCTIONS_DISCARD_MESSAGE } from "@/components/deck-instructions-modal";
import LiveSessionBadges from "@/components/live-session-badges";
import ServiceRegistrationModal from "@/components/service-registration-modal";
import DeckManagementPanel from "@/components/deck-management-panel";
import CredentialRegistrationModal from "@/components/credential-registration-modal";
import PlaybookRegistrationModal from "@/components/playbook-registration-modal";
import PlaybookDetailsModal from "@/components/playbook-details-modal";
import CredentialDetailsModal from "@/components/credential-details-modal";
import ServiceDetailsModal from "@/components/service-details-modal";
import ImportBundleModal from "@/components/import-bundle-modal";
import { useWebSocket } from "@/hooks/use-websocket";
import { useDragAndDrop } from "@/hooks/use-drag-and-drop";
import { useEditingDeck } from "@/hooks/use-editing-deck";
import { MCP_CARD_COLOR, API_KEY_CARD_COLOR, PLAYBOOK_CARD_COLOR, CARD_FACE_CLASS, cardAccentStyle } from "@/lib/card-colors";
import { downloadBundleJson, exportBundle } from "@/lib/export-import";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Search, Layers, Bolt, Server, KeyRound, BookOpen, Plus, Filter, ArrowUpDown, AlertTriangle, LayoutGrid, Download, Upload, GitPullRequest, ShieldCheck, ScrollText } from "lucide-react";
import { Link } from "wouter";
import { listPlaybookPatches } from "@/lib/playbook-patches";
import { getFeedbackSignalCount } from "@/lib/feedback-signals";
import { DASHBOARD_COLLECTION_STALE_MS, isDashboardAuthError } from "@/lib/queryClient";
import { copyMcpEndpointToClipboard } from "@/lib/mcp-endpoint";
import AgentDeckLogo from "@/assets/AgentDeckLogo3.png";
import { useToast } from "@/hooks/use-toast";
import DashboardRecovery, { DECK_DEALER_LINE } from "@/components/dashboard-recovery";

/** One visible Collection card: Default order plus its raw 30-day count. */
interface CollectionCardEntry extends CollectionSortItem {
  playbook?: Playbook;
  credential?: Credential;
  service?: Service;
}

// Stable empty lists so the memoized maps and collection below keep their
// references while a query is still unresolved (no fresh `[]` per render).
const EMPTY_SERVICES: Service[] = [];
const EMPTY_CREDENTIALS: Credential[] = [];
const EMPTY_PLAYBOOKS: Playbook[] = [];

export default function Home() {
  const [searchQuery, setSearchQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [warningsOnlyFilter, setWarningsOnlyFilter] = useState(false);
  const [sortMode, setSortMode] = useState<CollectionSortMode>("default");
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [selectedService, setSelectedService] = useState<Service | null>(null);
  const [serviceDetailsModalOpen, setServiceDetailsModalOpen] = useState(false);
  const [serviceDetailsFocusConnect, setServiceDetailsFocusConnect] = useState(false);
  const [credentialModalOpen, setCredentialModalOpen] = useState(false);
  const [selectedCredentialId, setSelectedCredentialId] = useState<string | null>(null);
  const [credentialDetailsOpen, setCredentialDetailsOpen] = useState(false);
  const [playbookModalOpen, setPlaybookModalOpen] = useState(false);
  const [selectedPlaybookId, setSelectedPlaybookId] = useState<string | null>(null);
  const [playbookDetailsOpen, setPlaybookDetailsOpen] = useState(false);
  const [importBundleOpen, setImportBundleOpen] = useState(false);
  const [exportingAll, setExportingAll] = useState(false);
  const [hoveredCardId, setHoveredCardId] = useState<string | null>(null);
  
  const { toast } = useToast();

  // WebSocket connection for real-time updates
  const { connectionStatus } = useWebSocket();

  const { data: proposedPatches = [] } = useQuery({
    queryKey: ["/api/playbook-patches", "proposed"],
    queryFn: () => listPlaybookPatches("proposed"),
  });

  const { data: openSignalCount = 0 } = useQuery({
    queryKey: ["/api/feedback-signals/count", "available"],
    queryFn: () => getFeedbackSignalCount(),
  });

  const { data: dashboardContext } = useQuery<{ success: boolean; data: { hosted: boolean } }>({
    queryKey: ["/api/dashboard-auth/context"],
  });

  const handleExportAll = async () => {
    setExportingAll(true);
    try {
      const bundle = await exportBundle({ scope: "collection" });
      downloadBundleJson(bundle, "backup.agent-deck.json");
      toast({
        title: "Exported collection",
        description: `${bundle.services.length} services, ${bundle.playbooks.length} playbooks, ${bundle.decks.length} decks`,
      });
    } catch (error) {
      toast({
        title: "Export failed",
        description: error instanceof Error ? error.message : "Unknown error",
        variant: "destructive",
      });
    } finally {
      setExportingAll(false);
    }
  };
  
  // Fetch decks
  const { data: decksResponse, isLoading: decksLoading, error: decksError } = useQuery<{success: boolean, data: Deck[]}>({
    queryKey: ['/api/decks'],
  });

  const decksArray = decksResponse?.data || [];
  const { editingDeck, editingDeckId, setEditingDeckId } = useEditingDeck(decksArray);
  const [instructionsDirty, setInstructionsDirty] = useState(false);

  // The Instructions modal lives on the selected deck; switching decks with
  // an unsaved draft requires confirmation so the draft cannot be lost.
  const handleSelectDeck = (deckId: string) => {
    if (deckId !== editingDeckId && instructionsDirty) {
      if (!window.confirm(DECK_INSTRUCTIONS_DISCARD_MESSAGE)) {
        return;
      }
    }
    setEditingDeckId(deckId);
  };

  const {
    handleDragStart,
    handleCredentialDragStart,
    handlePlaybookDragStart,
    handleDragEnd,
    handleDrop,
    handleGlobalDrop,
    isDraggingFromDeck,
  } = useDragAndDrop(editingDeckId);

  // Fetch services
  const {
    data: servicesResponse,
    isLoading: servicesLoading,
    error: servicesError,
    refetch: refetchServices,
    isFetching: servicesFetching,
  } = useQuery<{ success: boolean; data: Service[] }>({
    queryKey: ["/api/services"],
    staleTime: DASHBOARD_COLLECTION_STALE_MS,
  });

  // Fetch credentials (API keys)
  const { data: credentialsResponse, isLoading: credentialsLoading } = useQuery<{ success: boolean; data: Credential[] }>({
    queryKey: ["/api/credentials/vault"],
    staleTime: DASHBOARD_COLLECTION_STALE_MS,
  });

  const { data: playbooksResponse, isLoading: playbooksLoading } = useQuery<{ success: boolean; data: Playbook[] }>({
    queryKey: ["/api/playbooks/vault"],
    staleTime: DASHBOARD_COLLECTION_STALE_MS,
  });

  const { data: collectionWarningsResponse } = useQuery<{ success: boolean; data: CollectionWarningsPayload }>({
    queryKey: ["/api/collection/warnings"],
    staleTime: DASHBOARD_COLLECTION_STALE_MS,
  });

  // One shared trailing-30-day usage classification for the whole grid —
  // never one request per card. Loading/error yields no rows, so cards
  // omit the mark instead of showing a misleading category.
  const { data: cardUsageResponse } = useCardUsage();

  const cardUsageLookup = useMemo(
    () => buildCardUsageLookup(cardUsageResponse?.data?.cards),
    [cardUsageResponse?.data?.cards],
  );

  const servicesArray = servicesResponse?.data ?? EMPTY_SERVICES;
  const credentialsArray = credentialsResponse?.data ?? EMPTY_CREDENTIALS;
  const playbooksArray = playbooksResponse?.data ?? EMPTY_PLAYBOOKS;

  const collectionWarnings = useMemo(
    () => toCollectionWarningsView(collectionWarningsResponse?.data),
    [collectionWarningsResponse?.data],
  );

  // Usage rows are unknown — never zero — while loading or on error, so
  // usage sorting stays off and Default order is preserved until rows arrive.
  const usageAvailable = Array.isArray(cardUsageResponse?.data?.cards);

  // Payloads by id for the unified grid render below. The search/type/
  // warnings filtering plus Default ordering lives in the pure
  // `buildDefaultOrderedCollection` helper (unit-tested) so the page only
  // reattaches the card payloads here.
  const serviceById = useMemo(
    () => new Map(servicesArray.map((service) => [service.id, service])),
    [servicesArray],
  );
  const credentialById = useMemo(
    () => new Map(credentialsArray.map((credential) => [credential.id, credential])),
    [credentialsArray],
  );
  const playbookById = useMemo(
    () => new Map(playbooksArray.map((playbook) => [playbook.id, playbook])),
    [playbooksArray],
  );

  // Default order is exactly the pre-ticket grouped order (playbooks, then
  // credentials, then services) after the search/type/warnings filters.
  // Usage modes reorder this one mixed list by raw 30-day usageCount and
  // render through the existing card components below — never per group and
  // without duplicating card markup. Memo inputs are all stable (query data,
  // memoized lookups, state primitives), so this only recomputes when one of
  // them actually changes.
  const defaultOrderedCollection: CollectionCardEntry[] = useMemo(
    () =>
      buildDefaultOrderedCollection(
        {
          services: servicesArray,
          credentials: credentialsArray,
          playbooks: playbooksArray,
        },
        {
          searchQuery,
          typeFilter,
          warningsOnly: warningsOnlyFilter,
          warnings: collectionWarnings,
          getUsageCount: (kind, id) => cardUsageLookup.get(cardUsageKey(kind, id))?.usageCount,
        },
      ).map((entry): CollectionCardEntry => {
        if (entry.kind === "playbook") {
          return { ...entry, playbook: playbookById.get(entry.id) };
        }
        if (entry.kind === "credential") {
          return { ...entry, credential: credentialById.get(entry.id) };
        }
        return { ...entry, service: serviceById.get(entry.id) };
      }),
    [
      servicesArray,
      credentialsArray,
      playbooksArray,
      searchQuery,
      typeFilter,
      warningsOnlyFilter,
      collectionWarnings,
      cardUsageLookup,
      serviceById,
      credentialById,
      playbookById,
    ],
  );

  const collectionCount = defaultOrderedCollection.length;

  const sortedCollection = useMemo(
    () => sortCollectionItems(defaultOrderedCollection, sortMode, usageAvailable),
    [defaultOrderedCollection, sortMode, usageAvailable],
  );

  if (servicesError) console.error('Services error:', servicesError);
  if (decksError) console.error('Decks error:', decksError);

  const clearCollectionFilters = () => {
    setSearchQuery("");
    setTypeFilter("");
    setWarningsOnlyFilter(false);
  };

  const hasActiveCollectionFilters = Boolean(searchQuery || typeFilter || warningsOnlyFilter);
  const editingDeckCredentialIds = new Set((editingDeck?.credentials ?? []).map((c) => c.id));
  const editingDeckPlaybookIds = new Set((editingDeck?.playbooks ?? []).map((p) => p.id));
  const editingDeckServices = editingDeck?.services || [];
  const editingDeckPlaybooks = editingDeck?.playbooks || [];

  // Handle card click: Google cards in `needs_reconnect` with a saved client
  // restart Google sign-in with one click; everything else opens details.
  const handleCardClick = createServiceCardClickHandler({
    getServiceWarnings: (serviceId) =>
      collectionWarnings.serviceWarnings.get(serviceId),
    openServiceDetails: (service, focusConnect) => {
      setSelectedService(service);
      setServiceDetailsFocusConnect(focusConnect);
      setServiceDetailsModalOpen(true);
    },
    toast,
  });

  const handlePlaybookClick = (playbook: Playbook) => {
    setSelectedPlaybookId(playbook.id);
    setPlaybookDetailsOpen(true);
  };

  const handleCredentialClick = (credential: Credential) => {
    setSelectedCredentialId(credential.id);
    setCredentialDetailsOpen(true);
  };

  const handleCardHover = (cardId: string | null) => {
    setHoveredCardId(cardId);
  };

  const hasFatalError = decksError;
  
  if (hasFatalError) {
    if (isDashboardAuthError(decksError) || isDashboardAuthError(servicesError)) {
      return <DashboardRecovery />;
    }
    const errorMessage =
      (decksError instanceof Error ? decksError.message : null) ??
      (servicesError instanceof Error ? servicesError.message : null) ??
      "There was an error loading the application data.";

    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-900">
        <div className="text-center max-w-lg px-4">
          <h2 className="text-2xl font-bold text-red-400 mb-4">Error Loading Data</h2>
          <p className="text-gray-300 mb-2">There was an error loading the application data.</p>
          <p className="text-gray-400 text-sm mb-4">{errorMessage}</p>
          <p className="text-gray-500 text-xs mb-6">
            Is the API running? Try <code className="text-gray-300">agent-deck stop &amp;&amp; agent-deck start</code>
          </p>
          <button
            onClick={() => window.location.reload()}
            className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
          >
            Reload Page
          </button>
        </div>
      </div>
    );
  }

  // Add loading state
  if (decksLoading || credentialsLoading || playbooksLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-900">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-yellow-400 mx-auto mb-4"></div>
          <p className="text-gray-300">Loading AgentDeck...</p>
        </div>
      </div>
    );
  }

  return (
    <div 
      className="flex min-h-dvh flex-col overflow-x-hidden"
      onDrop={handleGlobalDrop}
      onDragOver={(e) => e.preventDefault()}
      style={{
        position: 'relative',
        ...(isDraggingFromDeck && {
          background: 'linear-gradient(to bottom right, #1a1a2e, #16213e, #0f3460)',
        })
      }}
    >
      {/* Header */}
      <header
        className="relative z-20 shrink-0 bg-black/30 backdrop-blur-md border-b border-white/10"
        data-testid="top-bar"
      >
        <div className="container mx-auto px-4 py-2">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
            <div className="flex items-center gap-2">
              <img
                src={AgentDeckLogo}
                alt="Agent Deck Logo"
                className="h-9 w-9 shrink-0 object-contain"
              />
              <h1 className="whitespace-nowrap text-xl font-bold bg-linear-to-r from-yellow-400 to-yellow-600 bg-clip-text text-transparent" style={{background: 'linear-gradient(to right, #C4B643, #D4C760)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', backgroundClip: 'text'}}>
                AgentDeck
              </h1>
              <p className="sr-only">Build tool deck for your agent</p>
            </div>

            <div className="flex flex-nowrap items-center gap-2 overflow-x-auto -my-1 py-1 sm:gap-3">
              {/* Connection Status */}
              <button
                type="button"
                className={`flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 text-sm ${
                  connectionStatus === 'connected'
                    ? 'bg-emerald-500/20 border-emerald-500/30'
                    : 'bg-red-500/20 border-red-500/30'
                }`}
                data-testid="button-copy-mcp-url"
                onClick={() => {
                  void copyMcpEndpointToClipboard(toast);
                }}
                title="Click to copy MCP URL"
              >
                <span className={`h-2 w-2 shrink-0 rounded-full animate-pulse ${
                  connectionStatus === 'connected' ? 'bg-emerald-400' : 'bg-red-400'
                }`} aria-hidden />
                <span className={`font-ui-display hover:underline ${
                  connectionStatus === 'connected' ? 'text-emerald-300' : 'text-red-300'
                }`}>
                  Get MCP URL
                </span>
              </button>
              
              {/* Live MCP sessions (replaces editing-deck name/cards chip) */}
              <LiveSessionBadges highlightDeckId={editingDeckId ?? undefined} />

              {dashboardContext?.data.hosted && (
                <>
                  <Link href="/grants">
                    <Button variant="outline" size="sm" className="shrink-0 border-white/20 bg-white/5 text-[#E8F6F4]">
                      <ShieldCheck className="mr-2 h-4 w-4" />
                      <span className="font-ui-display">Grants</span>
                    </Button>
                  </Link>
                  <Link href="/audit">
                    <Button variant="outline" size="sm" className="shrink-0 border-white/20 bg-white/5 text-[#E8F6F4]">
                      <ScrollText className="mr-2 h-4 w-4" />
                      <span className="font-ui-display">Audit</span>
                    </Button>
                  </Link>
                </>
              )}

              <Link href="/feedback-signals">
                <Button variant="outline" size="sm" className="relative shrink-0 border-white/20 bg-white/5 text-[#E8F6F4]">
                  <span className="font-ui-display">Feedback</span>
                  {openSignalCount > 0 && (
                    <span
                      className="ml-2 rounded-full px-2 py-0.5 text-xs font-semibold"
                      style={{ background: "#C4B643", color: "#0A0A07" }}
                      title="Open feedback available for curation"
                    >
                      {openSignalCount}
                    </span>
                  )}
                </Button>
              </Link>

              <Link href="/playbook-patches">
                <Button variant="outline" size="sm" className="relative shrink-0 border-white/20 bg-white/5 text-[#E8F6F4]">
                  <GitPullRequest className="mr-2 h-4 w-4" />
                  <span className="font-ui-display">Review</span>
                  {proposedPatches.length > 0 && (
                    <span
                      className="ml-2 rounded-full px-2 py-0.5 text-xs font-semibold"
                      style={{ background: "#C4B643", color: "#0A0A07" }}
                      title="Proposed playbook patches"
                    >
                      {proposedPatches.length}
                    </span>
                  )}
                </Button>
              </Link>
            </div>
          </div>
        </div>
      </header>

      {/* Global Drop Zone Indicator */}
      {isDraggingFromDeck && (
        <div className="fixed inset-0 pointer-events-none z-50 flex items-center justify-center">
          <div className="bg-red-500/20 border-2 border-dashed border-red-500/50 rounded-lg p-8 text-center">
            <div className="text-red-400 text-lg font-bold mb-2">Drop to Remove</div>
            <div className="text-red-300 text-sm">Release to remove card from deck</div>
          </div>
        </div>
      )}

      <main className="container mx-auto flex min-h-0 flex-1 flex-col px-4 py-4 sm:py-6">
        {/*
          Narrow / portrait: page scrolls (no h-screen trap).
          xl+: fill remaining viewport height; collection scrolls inside its panel.
        */}
        <div className="grid min-w-0 grid-cols-1 gap-4 sm:gap-6 xl:min-h-0 xl:flex-1 xl:grid-cols-4 xl:overflow-hidden">
          
          {/* Left Sidebar - 25% width */}
          <div className="min-w-0 space-y-4 sm:space-y-6 xl:col-span-1 xl:min-h-0 xl:overflow-y-auto">
            {/* My Decks */}
            <div className="panel-surface h-64 overflow-hidden p-4 min-w-0 sm:h-72 xl:h-80">
              <DeckManagementPanel
                decks={decksArray}
                editingDeckId={editingDeckId}
                onSelectDeck={handleSelectDeck}
                isLoading={decksLoading}
              />
            </div>
            
            {/* Add Cards */}
            <div className="panel-surface p-4">
              <h2 className="text-lg font-bold mb-3 flex items-center">
                <Bolt className="w-4 h-4 mr-2" style={{ color: "#92E4DD" }} />
                <span className="font-ui-display" style={{ color: "#92E4DD" }}>Add Cards</span>
              </h2>
              
              <div className="space-y-2">
                <Button 
                  variant="ghost"
                  className={`w-full border-2 text-sm py-2 hover:opacity-90 ${CARD_FACE_CLASS}`}
                  style={cardAccentStyle(MCP_CARD_COLOR)}
                  onClick={() => setMcpModalOpen(true)}
                  data-testid="button-register-mcp"
                >
                  <Server className="w-3 h-3 mr-2" />
                  <span className="font-ui-display">Register MCP</span>
                </Button>
                
                <Button 
                  variant="ghost"
                  className={`w-full border-2 text-sm py-2 hover:opacity-90 ${CARD_FACE_CLASS}`}
                  style={cardAccentStyle(API_KEY_CARD_COLOR)}
                  onClick={() => setCredentialModalOpen(true)}
                  data-testid="button-register-api-key"
                >
                  <KeyRound className="w-3 h-3 mr-2" />
                  <span className="font-ui-display">Register API key</span>
                </Button>

                <Button 
                  variant="ghost"
                  className={`w-full border-2 text-sm py-2 hover:opacity-90 ${CARD_FACE_CLASS}`}
                  style={cardAccentStyle(PLAYBOOK_CARD_COLOR)}
                  onClick={() => setPlaybookModalOpen(true)}
                  data-testid="button-register-playbook"
                >
                  <BookOpen className="w-3 h-3 mr-2" />
                  <span className="font-ui-display">Register Playbook</span>
                </Button>
              </div>
            </div>
          </div>
          
          {/* Main Content - 75% width */}
          <div className="flex min-w-0 flex-col gap-4 sm:gap-6 xl:col-span-3 xl:h-full xl:min-h-0">
            {/* Deck editor */}
            <div className="panel-surface h-64 shrink-0 overflow-hidden p-4 min-w-0 sm:h-72 xl:h-80">
              {editingDeck ? (
                <div className="h-full">
                  <DeckBuilder
                    deck={editingDeck}
                    services={editingDeckServices}
                    credentials={editingDeck.credentials ?? []}
                    playbooks={editingDeckPlaybooks}
                    allServices={servicesArray}
                    collectionWarnings={collectionWarnings}
                    onDrop={handleDrop}
                    onDragStart={handleDragStart}
                    onCredentialDragStart={handleCredentialDragStart}
                    onPlaybookDragStart={handlePlaybookDragStart}
                    onDragEnd={handleDragEnd}
                    onCardClick={handleCardClick}
                    onPlaybookClick={handlePlaybookClick}
                    onCredentialClick={handleCredentialClick}
                    onInstructionsDirtyChange={setInstructionsDirty}
                  />
                </div>
              ) : (
                <div className="text-center h-full flex flex-col justify-center">
                  <div className="w-12 h-12 rounded-full bg-yellow-500/20 border border-yellow-500/30 flex items-center justify-center mx-auto mb-3">
                    <Layers className="w-6 h-6 text-yellow-400" />
                  </div>
                  <h3 className="text-lg font-bold mb-2" style={{color: '#92E4DD'}}>
                    No deck selected
                  </h3>
                  <p className="text-gray-300 mb-4 text-sm">
                    Create a deck or select one from the sidebar to edit its cards.
                  </p>
                  <div className="flex flex-col gap-2">
                    <Button 
                      onClick={() => {
                        const createButton = document.querySelector('[data-testid="create-deck-button"]') as HTMLButtonElement;
                        if (createButton) createButton.click();
                      }}
                      className="border text-sm py-2"
                      style={{
                        background: '#C4B643',
                        borderColor: '#C4B643',
                        color: 'black'
                      }}
                    >
                      <Plus className="w-4 h-4 mr-2" />
                      Create New Deck
                    </Button>
                    <Button 
                      variant="outline"
                      className="border-white/20 text-white hover:bg-white/10 text-sm py-2"
                      onClick={() => {
                        const deckPanel = document.querySelector('[data-testid="deck-management-panel"]');
                        if (deckPanel) deckPanel.scrollIntoView({ behavior: 'smooth' });
                      }}
                    >
                      <Layers className="w-4 h-4 mr-2" />
                      Manage Decks
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {/* My Collection */}
            <div
              className="panel-surface flex min-h-80 flex-col overflow-hidden p-4 min-w-0 sm:min-h-96 xl:min-h-0 xl:flex-1"
              data-testid="collection-panel"
            >
              <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-bold flex items-center">
                  <LayoutGrid className="w-4 h-4 mr-2" style={{ color: "#92E4DD" }} />
                  <span className="font-ui-display" style={{ color: "#92E4DD" }}>My Collection</span>
                  <span className="ml-3 text-sm font-normal text-gray-400">
                    ({collectionCount} cards)
                  </span>
                </h2>
                
                {/* Search and Filter Controls */}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 px-2 text-xs border-white/20 text-white hover:bg-white/10"
                    onClick={handleExportAll}
                    disabled={exportingAll}
                    title="Export all MCP, playbooks, and decks"
                    data-testid="button-export-all"
                  >
                    <Download className="w-3 h-3 mr-1" />
                    <span className="font-ui-display">{exportingAll ? "Exporting…" : "Export all"}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 px-2 text-xs border-white/20 text-white hover:bg-white/10"
                    onClick={() => setImportBundleOpen(true)}
                    title="Import a bundle file"
                    data-testid="button-import-bundle"
                  >
                    <Upload className="w-3 h-3 mr-1" />
                    <span className="font-ui-display">Import</span>
                  </Button>
                  {/* Search Input */}
                  <div className="relative">
                    <Search className="absolute left-2 top-1/2 transform -translate-y-1/2 text-gray-400 w-4 h-4" />
                    <Input
                      placeholder="Search..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="h-8 w-36 pl-8 text-sm bg-white/10 border-white/20 text-white placeholder-gray-400 sm:w-48"
                      data-testid="input-search"
                    />
                  </div>
                  
                  {/* Type Filter */}
                  <Select value={typeFilter || "all"} onValueChange={(v) => setTypeFilter(v === "all" ? "" : v)}>
                    <SelectTrigger className="w-30 h-8 bg-white/10 border-white/20 text-white text-xs shrink-0" data-testid="select-type">
                      <Filter className="w-3 h-3 mr-1 shrink-0" />
                      <SelectValue placeholder="Type" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All</SelectItem>
                      <SelectItem value="mcp">MCP</SelectItem>
                      <SelectItem value="local-mcp">Local MCP</SelectItem>
                      <SelectItem value="api-key">API Key</SelectItem>
                      <SelectItem value="playbook">Playbook</SelectItem>
                    </SelectContent>
                  </Select>

                  {/* Usage Sort */}
                  <Select
                    // While usage is unavailable the grid is in Default order,
                    // so show Default too; the retained sortMode resumes once
                    // usage rows arrive.
                    value={usageAvailable ? sortMode : "default"}
                    onValueChange={(v) => setSortMode(v as CollectionSortMode)}
                    disabled={!usageAvailable}
                  >
                    <SelectTrigger
                      className="w-30 h-8 bg-white/10 border-white/20 text-white text-xs shrink-0"
                      data-testid="select-sort"
                      title={
                        usageAvailable
                          ? "Sort collection by 30-day use"
                          : "Usage data unavailable — showing Default order"
                      }
                      aria-label="Sort collection"
                    >
                      <ArrowUpDown className="w-3 h-3 mr-1 shrink-0" />
                      <SelectValue placeholder="Sort" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">Default</SelectItem>
                      <SelectItem value="most-used">Most used</SelectItem>
                      <SelectItem value="least-used">Least used</SelectItem>
                    </SelectContent>
                  </Select>
                  
                  {(searchQuery || typeFilter || warningsOnlyFilter) && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-8 px-2 text-xs border-white/20 text-white hover:bg-white/10"
                      onClick={clearCollectionFilters}
                      title="Clear all filters"
                    >
                      Clear
                    </Button>
                  )}
                </div>
              </div>

              {collectionWarnings.total > 0 && (
                <button
                  type="button"
                  onClick={() => setWarningsOnlyFilter((active) => !active)}
                  className={`mb-3 w-full shrink-0 rounded-lg border px-3 py-2 text-left text-sm transition-colors ${
                    warningsOnlyFilter
                      ? "border-amber-300/60 bg-amber-500/15 text-amber-100"
                      : "border-amber-400/30 bg-amber-500/10 text-amber-100 hover:bg-amber-500/15"
                  }`}
                  data-testid="button-collection-warnings"
                >
                  <span className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                    <span>
                      {warningsOnlyFilter ? (
                        <>
                          Showing <strong>{collectionCount}</strong> card
                          {collectionCount === 1 ? "" : "s"} needing attention.
                          <span className="text-amber-200/80"> Click to show all cards.</span>
                        </>
                      ) : (
                        <>
                          <strong>{collectionWarnings.total}</strong> card
                          {collectionWarnings.total === 1 ? "" : "s"} need attention
                          {collectionWarnings.byKind.oauth_expired +
                            collectionWarnings.byKind.oauth_required >
                            0 && (
                            <>
                              {" "}
                              (
                              {collectionWarnings.byKind.oauth_expired +
                                collectionWarnings.byKind.oauth_required}{" "}
                              OAuth)
                            </>
                          )}
                          . <span className="text-amber-200/80">Click to filter.</span>
                        </>
                      )}
                    </span>
                  </span>
                </button>
              )}

              <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1 py-2">
              {servicesLoading || credentialsLoading || playbooksLoading ? (
                <div className="grid grid-cols-[repeat(auto-fill,5rem)] gap-y-2 pr-12">
                  {Array.from({ length: 10 }).map((_, i) => (
                    <div key={i} className="animate-pulse">
                      <div className="bg-white/10 rounded-lg w-32 h-48 aspect-2/3"></div>
                    </div>
                  ))}
                </div>
              ) : servicesError && isDashboardAuthError(servicesError) ? (
                <DashboardRecovery />
              ) : collectionCount === 0 && servicesError ? (
                <div className="text-center py-12 px-4" data-testid="collection-services-error">
                  <h3 className="text-lg font-semibold text-red-400 mb-2">Could not load services</h3>
                  <p className="text-gray-400 text-sm mb-4">
                    {servicesError instanceof Error
                      ? servicesError.message
                      : "The services request failed."}
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void refetchServices()}
                    disabled={servicesFetching}
                    data-testid="button-retry-services"
                  >
                    {servicesFetching ? "Retrying…" : "Retry"}
                  </Button>
                </div>
              ) : collectionCount === 0 ? (
                <div className="text-center py-12">
                  <div className="text-gray-400 mb-4">
                    <i className="fas fa-layer-group text-4xl"></i>
                  </div>
                  <h3 className="text-lg font-semibold text-gray-300 mb-2">No cards yet</h3>
                  <p className="text-gray-400 text-sm mb-4">
                    {hasActiveCollectionFilters
                      ? warningsOnlyFilter
                        ? "No cards with warnings match your current filters"
                        : "Try adjusting your search or filters"
                      : "Register an MCP server, API key, or playbook to get started"
                    }
                  </p>
                  {!hasActiveCollectionFilters && (
                    <div className="flex gap-3 justify-center">
                      <Button 
                        variant="ghost"
                        size="sm"
                        className={`border-2 hover:opacity-90 ${CARD_FACE_CLASS}`}
                        style={cardAccentStyle(MCP_CARD_COLOR)}
                        onClick={() => setMcpModalOpen(true)}
                        data-testid="button-register-mcp-empty"
                      >
                        <Server className="w-3 h-3 mr-1" />
                        <span className="font-ui-display">Register MCP</span>
                      </Button>
                      <Button 
                        variant="ghost"
                        size="sm"
                        className={`border-2 hover:opacity-90 ${CARD_FACE_CLASS}`}
                        style={cardAccentStyle(API_KEY_CARD_COLOR)}
                        onClick={() => setCredentialModalOpen(true)}
                        data-testid="button-register-api-key-empty"
                      >
                        <KeyRound className="w-3 h-3 mr-1" />
                        <span className="font-ui-display">Register API key</span>
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {servicesError ? (
                    <div
                      className="mb-3 rounded-lg border border-red-400/30 bg-red-500/10 px-3 py-2 text-sm text-red-100"
                      data-testid="collection-services-error-banner"
                    >
                      <span className="font-medium">Could not load services.</span>{" "}
                      {servicesError instanceof Error ? servicesError.message : "The request failed."}{" "}
                      <button
                        type="button"
                        className="ml-1 underline hover:text-white disabled:opacity-50"
                        onClick={() => void refetchServices()}
                        disabled={servicesFetching}
                        data-testid="button-retry-services"
                      >
                        {servicesFetching ? "Retrying…" : "Retry"}
                      </button>
                    </div>
                  ) : null}
                <div
                  className="relative isolate grid grid-cols-[repeat(auto-fill,5rem)] gap-y-2 pr-12"
                  style={{ isolation: "isolate" }}
                  data-testid="collection-card-grid"
                >
                  {sortedCollection.map((entry, index) => {
                    const { playbook, credential, service } = entry;
                    return (
                      <div
                        key={`${entry.kind}:${entry.id}`}
                        className="relative group"
                        style={{
                          zIndex:
                            hoveredCardId === entry.id ? 999999 : collectionCount - index,
                        }}
                      >
                        {entry.kind === "playbook" && playbook ? (
                          <PlaybookCardComponent
                            playbook={playbook}
                            isInActiveDeck={editingDeckPlaybookIds.has(playbook.id)}
                            activeDeck={editingDeck ?? undefined}
                            isInCollection
                            onDragStart={handlePlaybookDragStart}
                            onDragEnd={handleDragEnd}
                            onCardClick={handlePlaybookClick}
                            onMouseEnter={() => handleCardHover(playbook.id)}
                            onMouseLeave={() => handleCardHover(null)}
                            warnings={collectionWarnings.playbookWarnings.get(playbook.id)}
                            usage={cardUsageLookup.get(cardUsageKey("playbook", playbook.id))}
                          />
                        ) : null}
                        {entry.kind === "credential" && credential ? (
                          <CredentialCardComponent
                            credential={credential}
                            isInActiveDeck={editingDeckCredentialIds.has(credential.id)}
                            activeDeck={editingDeck ?? undefined}
                            isInCollection
                            onDragStart={handleCredentialDragStart}
                            onDragEnd={handleDragEnd}
                            onMouseEnter={() => handleCardHover(credential.id)}
                            onMouseLeave={() => handleCardHover(null)}
                            onCardClick={handleCredentialClick}
                            warnings={collectionWarnings.credentialWarnings.get(credential.id)}
                            usage={cardUsageLookup.get(cardUsageKey("credential", credential.id))}
                          />
                        ) : null}
                        {entry.kind === "service" && service ? (
                          <CardComponent
                            service={service}
                            onDragStart={handleDragStart}
                            onDragEnd={handleDragEnd}
                            isInActiveDeck={editingDeck?.services?.some((s) => s.id === service.id) || false}
                            onCardClick={handleCardClick}
                            isInCollection={true}
                            onMouseEnter={() => handleCardHover(service.id)}
                            onMouseLeave={() => handleCardHover(null)}
                            activeDeck={editingDeck ?? undefined}
                            warnings={collectionWarnings.serviceWarnings.get(service.id)}
                            usage={cardUsageLookup.get(cardUsageKey("service", service.id))}
                          />
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                </>
              )}
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer
        className="shrink-0 border-t border-white/5 py-2 text-center text-xs text-gray-500"
        data-testid="deck-dealer-note"
      >
        {DECK_DEALER_LINE}
      </footer>

      {/* Cyberpunk Background Effects — wrapper positions, inner orb animates */}
      <div className="fixed inset-0 pointer-events-none z-0 overflow-hidden">
        <div className="absolute top-20 left-20">
          <div className="h-96 w-96 rounded-full bg-cyan-500/10 blur-3xl animate-orb-drift-1" />
        </div>
        <div className="absolute bottom-20 right-20">
          <div className="h-96 w-96 rounded-full bg-pink-500/10 blur-3xl animate-orb-drift-2" />
        </div>
        <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
          <div className="h-96 w-96 rounded-full bg-purple-500/5 blur-3xl animate-orb-drift-3" />
        </div>
      </div>

      {/* Modals */}
      <ServiceRegistrationModal
        type="mcp"
        open={mcpModalOpen}
        onOpenChange={setMcpModalOpen}
      />

      <ServiceDetailsModal
        service={selectedService}
        isOpen={serviceDetailsModalOpen}
        focusConnect={serviceDetailsFocusConnect}
        onClose={() => {
          setServiceDetailsModalOpen(false);
          setServiceDetailsFocusConnect(false);
        }}
      />

      <CredentialRegistrationModal
        open={credentialModalOpen}
        onOpenChange={setCredentialModalOpen}
      />

      <CredentialDetailsModal
        credentialId={selectedCredentialId}
        open={credentialDetailsOpen}
        onOpenChange={setCredentialDetailsOpen}
      />

      <PlaybookRegistrationModal
        open={playbookModalOpen}
        onOpenChange={setPlaybookModalOpen}
      />

      <PlaybookDetailsModal
        playbookId={selectedPlaybookId}
        open={playbookDetailsOpen}
        onOpenChange={setPlaybookDetailsOpen}
      />

      <ImportBundleModal
        open={importBundleOpen}
        onOpenChange={setImportBundleOpen}
      />
    </div>
  );
}
