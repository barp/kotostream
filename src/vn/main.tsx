import React from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/tokens.css';
import '../dashboard/dashboard.css';
import '../content/overlay/overlay.css';
import './vn.css';
import { VnApp } from './VnApp';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <VnApp />
  </React.StrictMode>
);
