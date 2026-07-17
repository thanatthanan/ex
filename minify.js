const fs = require('fs');
const path = require('path');

// 1. Minify CSS
const cssPath = path.join(__dirname, 'public', 'css', 'style.css');
const minCssPath = path.join(__dirname, 'public', 'css', 'style.min.css');

if (fs.existsSync(cssPath)) {
  let css = fs.readFileSync(cssPath, 'utf8');
  css = css
    .replace(/\/\*[\s\S]*?\*\//g, '') // remove comments
    .replace(/\s+/g, ' ')             // collapse whitespace
    .replace(/\s*([\{\}:;,])\s*/g, '$1') // remove spaces around selectors, brackets, commas, semicolons
    .replace(/;}/g, '}');             // remove trailing semicolons before closing brace
  fs.writeFileSync(minCssPath, css.trim(), 'utf8');
  console.log('style.css minified into style.min.css successfully!');
} else {
  console.error('style.css not found!');
}

// 2. Minify Translations JS
const transPath = path.join(__dirname, 'public', 'js', 'translations.js');
const minTransPath = path.join(__dirname, 'public', 'js', 'translations.min.js');

if (fs.existsSync(transPath)) {
  let js = fs.readFileSync(transPath, 'utf8');
  js = js
    .replace(/\/\/.*/g, '') // remove single-line comments
    .replace(/\/\*[\s\S]*?\*\//g, '') // remove multi-line comments
    .replace(/\s+/g, ' ')             // collapse whitespace
    .replace(/\s*([\{\}:;,])\s*/g, '$1'); // remove spaces around delimiters
  fs.writeFileSync(minTransPath, js.trim(), 'utf8');
  console.log('translations.js minified into translations.min.js successfully!');
} else {
  console.error('translations.js not found!');
}
