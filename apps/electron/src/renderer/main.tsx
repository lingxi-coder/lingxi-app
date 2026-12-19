import React from 'react';
import ReactDOM from 'react-dom/client';
import './global.css';
import './components/settings/pages/ProviderAccounts.css';
import '../../../../packages/chat-ui/session-thumbnail.css';
import { App } from './App';
import { Theme } from './theme/ThemeContext';
import { tokens } from './theme/tokens';
const OfflineIm = React.lazy(async () => ({ default: (await import('./components/settings/pages/ImConnections')).ImConnections }));

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    {location.search === '?im-offline'
      ? <Theme.Provider value={tokens(false)}><React.Suspense fallback={null}><OfflineIm /></React.Suspense></Theme.Provider>
      : <App />}
  </React.StrictMode>,
);
