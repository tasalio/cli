import { greet } from './greet.js';

document.body.textContent = greet('vite');
import('./lazy.js').then(({ fail }) => window.addEventListener('click', fail));
