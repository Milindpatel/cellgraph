import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { WorkbookList } from './WorkbookList';
import { WorkbookView } from './WorkbookView';
import './styles.css';

function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

function App() {
  const hash = useHash();
  const m = /^#\/wb\/([0-9a-f-]{36})/i.exec(hash);
  return m ? <WorkbookView key={m[1]} id={m[1]!} /> : <WorkbookList />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
