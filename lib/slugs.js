const crypto = require('node:crypto');
const lists = [1, 2, 3].map(position => require(`./words/position-${position}.json`));
for (const words of lists) {
  if (words.length < 1000 || new Set(words).size !== words.length || words.some(word => !/^[a-z]{3,9}$/.test(word))) {
    throw new Error('Share URL word lists must contain at least 1,000 distinct safe words per position.');
  }
}
function generateSlug() { return lists.map(words => words[crypto.randomInt(words.length)]).join('-'); }
module.exports = generateSlug;
module.exports.wordLists = lists;
