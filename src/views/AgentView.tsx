import { useState } from 'react'
import { ChatCircleDots, Wallet } from 'phosphor-react'
import { ChatPanel } from '../agent/components/ChatPanel'
import { HoldingsReviewPanel } from '../agent/components/HoldingsReviewPanel'
import { GlassLayer, GlassLens } from '../components/liquid-glass'
import type { Translation } from '../types'

const TRACK_OPTICS = { pointerLight: false }

interface AgentViewProps {
  t: Translation
  language: 'zh' | 'en'
}

type AgentTab = 'chat' | 'holdings'

export default function AgentView({ t, language }: AgentViewProps) {
  const [tab, setTab] = useState<AgentTab>('chat')

  return (
    <div className="agent-view">
      <div className="agent-view-header">
        <div className="agent-view-info">
          <h2>{t.agent.title}</h2>
          <p>{t.agent.description}</p>
        </div>
        <div className="agent-view-features">
          <span className="agent-feature">📊 {t.agent.featureReview}</span>
          <span className="agent-feature">📈 {t.agent.featureAnalysis}</span>
          <span className="agent-feature">🧠 {t.agent.featureTheory}</span>
          <span className="agent-feature">🔍 {t.agent.featureSearch}</span>
        </div>
      </div>

      <div className="agent-tabs" role="tablist" data-glass-host="">
        <GlassLayer surface="hybrid" swell={false} pull={false} optics={TRACK_OPTICS} />
        <GlassLens value={tab} />
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'chat'}
          className={`agent-tab lg-agent-tab ${tab === 'chat' ? 'agent-tab-active' : ''}`}
          onClick={() => setTab('chat')}
        >
          {tab === 'chat' && <span data-glass-highlight="" className="lg-lens-highlight" />}
          <span className="lg-segmented-text lg-tab-inner">
            <ChatCircleDots size={16} />
            {t.holdings.tabChat}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'holdings'}
          className={`agent-tab lg-agent-tab ${tab === 'holdings' ? 'agent-tab-active' : ''}`}
          onClick={() => setTab('holdings')}
        >
          {tab === 'holdings' && <span data-glass-highlight="" className="lg-lens-highlight" />}
          <span className="lg-segmented-text lg-tab-inner">
            <Wallet size={16} />
            {t.holdings.tabHoldings}
          </span>
        </button>
      </div>

      <div className="agent-view-chat">
        {tab === 'chat' ? (
          <ChatPanel t={t} language={language} />
        ) : (
          <HoldingsReviewPanel t={t} language={language} />
        )}
      </div>
    </div>
  )
}
