import React, { useState } from 'react'
import { SessionProvider, useSession } from './context/SessionContext'
import { Sidebar } from './components/Sidebar'
import { Header } from './components/Header'
import { TrajectoryStream } from './components/TrajectoryStream'
import { FloatingInputArea } from './components/FloatingInputArea'
import { TodoList } from './components/TodoList'
import { EventReplayView } from './components/EventReplayView'
import { ApprovalCard } from './components/ApprovalCard'
import { QuestionCard } from './components/QuestionCard'

export const AppContent: React.FC = () => {
  const [isCollapsed, setIsCollapsed] = useState(false)
  const { activeTab } = useSession()

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-white text-slate-900 select-none">
      {/* Integrated Full-Height Left Sidebar */}
      <Sidebar
        isCollapsed={isCollapsed}
        onToggleCollapse={() => setIsCollapsed((prev) => !prev)}
      />

      {/* Main Execution Workspace (Right Area) */}
      <div className="flex-1 flex flex-col h-full overflow-hidden bg-white">
        <Header />

        <main className="flex-1 flex flex-col overflow-hidden relative">
          <TodoList />
          {activeTab === 'trajectory' ? <EventReplayView /> : <TrajectoryStream />}
          <ApprovalCard />
          <QuestionCard />
          <FloatingInputArea />
        </main>
      </div>
    </div>
  )
}

export const App: React.FC = () => {
  return (
    <SessionProvider>
      <AppContent />
    </SessionProvider>
  )
}

export default App
