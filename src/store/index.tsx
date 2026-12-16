import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useState,
  type ReactNode,
} from 'react'
import type { ParsedTrade, ReviewNote, TradeGroup } from '../types'
import { editLedger, hydrateLedger, type Ledger } from '../engine/ledger'
import {
  probeBackendDb,
  syncImportBatch,
  syncReviewNote,
  syncTradeGroups,
  syncTrades,
} from './persistence'

export interface ImportBatch {
  id: string
  filename: string
  importedAt: string
  rowCount: number
  status: 'draft' | 'imported' | 'failed'
}

export interface AppState {
  trades: ParsedTrade[]
  tradeGroups: TradeGroup[]
  reviewNotes: Record<string, ReviewNote>
  importBatches: ImportBatch[]
  storageWarning?: boolean
}

type Action =
  | { type: 'IMPORT_LEDGER'; payload: { next: Ledger; added: ParsedTrade[]; batch: ImportBatch } }
  | { type: 'UPDATE_REVIEW_NOTE'; payload: { groupId: string; note: ReviewNote } }
  | { type: 'UPDATE_TRADE'; payload: { index: number; trade: ParsedTrade } }

const STORAGE_KEY = 'trade-review-state'

function loadFromStorage(): Partial<AppState> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const saved = JSON.parse(raw)
    if (
      !Array.isArray(saved?.trades) || !Array.isArray(saved?.tradeGroups) ||
      (saved.importBatches !== undefined && !Array.isArray(saved.importBatches)) ||
      (saved.reviewNotes !== undefined && (
        !saved.reviewNotes || typeof saved.reviewNotes !== 'object' || Array.isArray(saved.reviewNotes)
      ))
    ) return { storageWarning: true }

    // Hydration can fail on a syntactically valid snapshot with a malformed
    // legacy row. Keep the original bytes and expose the same read warning.
    return { ...saved, ...hydrateLedger(saved) }
  } catch {
    // Never replace an unreadable existing snapshot with the default state.
    return { storageWarning: true }
  }
}

function saveToStorage(state: AppState) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    return true
  } catch {
    return false
  }
}

const initialState: AppState = {
  trades: [],
  tradeGroups: [],
  reviewNotes: {},
  importBatches: [],
}

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'IMPORT_LEDGER':
      return {
        ...state,
        trades: action.payload.next.trades,
        tradeGroups: action.payload.next.tradeGroups,
        importBatches: [...state.importBatches, action.payload.batch],
      }
    case 'UPDATE_REVIEW_NOTE':
      return {
        ...state,
        reviewNotes: {
          ...state.reviewNotes,
          [action.payload.groupId]: action.payload.note,
        },
      }
    case 'UPDATE_TRADE':
      return { ...state, ...editLedger(state, action.payload.index, action.payload.trade) }
    default:
      return state
  }
}

const StateContext = createContext<AppState>(initialState)
const DispatchContext = createContext<React.Dispatch<Action>>(() => {})

/**
 * Mirror a state-mutating action to the backend on a best-effort basis. Runs
 * after the pure reducer dispatch; each sync helper no-ops when the backend DB
 * is unavailable, so this is a transparent enhancement over localStorage.
 */
function syncAction(action: Action): void {
  switch (action.type) {
    case 'IMPORT_LEDGER':
      syncTrades(action.payload.added)
      syncTradeGroups(action.payload.next.tradeGroups)
      syncImportBatch(action.payload.batch)
      break
    case 'UPDATE_REVIEW_NOTE':
      syncReviewNote(action.payload.groupId, action.payload.note)
      break
  }
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState, (init) => ({
    ...init,
    ...loadFromStorage(),
  }))

  const [writeFailed, setWriteFailed] = useState(false)
  useEffect(() => {
    if (!state.storageWarning) setWriteFailed(!saveToStorage(state))
  }, [state])

  // Detect backend DB availability once; enables write-through sync.
  useEffect(() => {
    void probeBackendDb()
  }, [])

  // Dispatch wrapper: pure state update first, then best-effort backend sync.
  const enhancedDispatch = useCallback<React.Dispatch<Action>>((action) => {
    dispatch(action)
    syncAction(action)
  }, [])

  return (
    <StateContext.Provider value={writeFailed ? { ...state, storageWarning: true } : state}>
      <DispatchContext.Provider value={enhancedDispatch}>{children}</DispatchContext.Provider>
    </StateContext.Provider>
  )
}

export function useAppState() {
  return useContext(StateContext)
}

export function useAppDispatch() {
  return useContext(DispatchContext)
}
