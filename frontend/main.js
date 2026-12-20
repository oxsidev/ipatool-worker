import { createApp } from 'vue'
import { createPinia } from 'pinia'

// Design tokens (Radix Colors)
import '@radix-ui/colors/slate.css'
import '@radix-ui/colors/slate-dark.css'
import '@radix-ui/colors/blue.css'
import '@radix-ui/colors/blue-dark.css'
import '@radix-ui/colors/red.css'
import '@radix-ui/colors/red-dark.css'
import '@radix-ui/colors/amber.css'
import '@radix-ui/colors/amber-dark.css'
import '@radix-ui/colors/grass.css'
import '@radix-ui/colors/grass-dark.css'

import { reportUnexpectedError } from './utils/requestFeedback.js'
import App from './App.vue'
import './tokens.css'
import './style.css'

const app = createApp(App)
const pinia = createPinia()

app.config.errorHandler = reportUnexpectedError
window.addEventListener('error', reportUnexpectedError)
window.addEventListener('unhandledrejection', reportUnexpectedError)

try {
  app.use(pinia)
  app.mount('#app')
} catch {
  reportUnexpectedError()
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/service-worker.js').catch(() => {})
  }, { once: true })
}
