import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ComputerUse } from '../../src/renderer/components/settings/pages/ComputerUse';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import { computerHost, computerSettingsFixture } from './computer-settings-host';
Object.assign(window, { lingxi: computerHost, computerSettingsFixture });
function Fixture() {
  const [dark, setDark] = useState(false);
  Object.assign((window as unknown as { computerSettingsFixture: object }).computerSettingsFixture, { setDark });
  const t = tokens(dark);
  return <Theme.Provider value={t}><main className="settings-content-scroll" style={{ height: '100vh', overflow: 'auto', background: t.windowBg }}><div className="settings-content-inner settings-computer-use-content"><ComputerUse /></div></main></Theme.Provider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
