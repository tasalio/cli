import('./lazy.js').then(({ fail }) => setTimeout(fail, 0));
console.log('hello webpack');
