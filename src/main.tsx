import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { CustomerDisplayView } from './views/CustomerDisplayView.tsx';
import { PhoneScannerView } from './views/PhoneScannerView.tsx';
import './index.css';

const pathname = window.location.pathname.replace(/\/+$/, '');
const params = new URLSearchParams(window.location.search);
const isCustomerDisplay =
  pathname === '/customer-display' || params.get('view') === 'customer-display';
const isPhoneScanner =
  pathname === '/phone-scanner' || params.get('view') === 'phone-scanner';

createRoot(document.getElementById('root')!).render(
  isPhoneScanner ? (
    <PhoneScannerView />
  ) : isCustomerDisplay ? (
    <CustomerDisplayView />
  ) : (
    <App />
  ),
);
