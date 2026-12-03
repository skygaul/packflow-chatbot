import { createRoot } from 'react-dom/client'
import App from './App'
// Fonts are bundled with the site (no Google Fonts or jsdelivr requests). General Sans still comes from Fontshare (index.html).
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import '@fontsource/geist-mono/400.css'
import './styles.css'

createRoot(document.getElementById('root')!).render(<App />)
