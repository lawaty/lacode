(function () {
  'use strict';

  var resultsEl = document.getElementById('mkdocs-search-results');
  if (!resultsEl) {
    return;
  }

  var input = document.getElementById('mkdocs-search-query');
  var form = document.getElementById('content_search');
  var noResultsText =
    resultsEl.getAttribute('data-no-results-text') || 'No results found';
  var docsPromise = null;
  var searchToken = 0;

  function getQueryFromLocation() {
    var params = new URLSearchParams(window.location.search);
    return params.get('q') || '';
  }

  function loadIndex() {
    if (!docsPromise) {
      docsPromise = fetch('./search/search_index.json')
        .then(function (response) {
          if (!response.ok) {
            throw new Error('Failed to load search index: ' + response.status);
          }
          return response.json();
        })
        .then(function (data) {
          return data.docs || [];
        });
    }
    return docsPromise;
  }

  function countOccurrences(haystack, needle) {
    var count = 0;
    var pos = 0;
    while ((pos = haystack.indexOf(needle, pos)) !== -1) {
      count++;
      pos += needle.length;
    }
    return count;
  }

  function splitTerms(query) {
    return query
      .toLowerCase()
      .split(/\s+/)
      .filter(function (term) {
        return term.length > 0;
      });
  }

  function search(docs, query) {
    var terms = splitTerms(query);
    if (!terms.length) {
      return [];
    }
    var matches = [];
    for (var i = 0; i < docs.length; i++) {
      var doc = docs[i];
      var title = (doc.title || '').toLowerCase();
      var text = (doc.text || '').toLowerCase();
      var combined = title + '\n' + text;
      var score = 0;
      var allFound = true;
      for (var j = 0; j < terms.length; j++) {
        var term = terms[j];
        if (combined.indexOf(term) === -1) {
          allFound = false;
          break;
        }
        score +=
          countOccurrences(title, term) * 50 +
          Math.min(countOccurrences(text, term), 10);
      }
      if (allFound) {
        matches.push({ doc: doc, score: score });
      }
    }
    matches.sort(function (a, b) {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return (a.doc.location || '').localeCompare(b.doc.location || '');
    });
    return matches;
  }

  function makeSnippet(text, terms) {
    if (!text) {
      return '';
    }
    var lower = text.toLowerCase();
    var bestPos = -1;
    for (var i = 0; i < terms.length; i++) {
      var pos = lower.indexOf(terms[i]);
      if (pos !== -1 && (bestPos === -1 || pos < bestPos)) {
        bestPos = pos;
      }
    }
    var start = bestPos > 60 ? bestPos - 60 : 0;
    var end = Math.min(text.length, start + 180);
    var snippet = text
      .slice(start, end)
      .replace(/\s+/g, ' ')
      .trim();
    if (start > 0) {
      snippet = '\u2026' + snippet;
    }
    if (end < text.length) {
      snippet = snippet + '\u2026';
    }
    return snippet;
  }

  function render(query, matches) {
    resultsEl.textContent = '';
    if (!query || !query.trim()) {
      return;
    }
    if (!matches.length) {
      resultsEl.textContent = noResultsText;
      return;
    }
    var terms = splitTerms(query);
    var fragment = document.createDocumentFragment();
    matches.forEach(function (match) {
      var doc = match.doc;
      var article = document.createElement('article');
      var heading = document.createElement('h3');
      var link = document.createElement('a');
      link.href = './' + (doc.location || '');
      link.textContent = doc.title || doc.location || 'Untitled';
      heading.appendChild(link);
      article.appendChild(heading);
      var snippet = makeSnippet(doc.text || '', terms);
      if (snippet) {
        var paragraph = document.createElement('p');
        paragraph.textContent = snippet;
        article.appendChild(paragraph);
      }
      fragment.appendChild(article);
    });
    resultsEl.appendChild(fragment);
  }

  function runSearch(query) {
    if (!query || !query.trim()) {
      resultsEl.textContent = '';
      return;
    }
    var token = ++searchToken;
    loadIndex()
      .then(function (docs) {
        if (token !== searchToken) {
          return;
        }
        render(query, search(docs, query));
      })
      .catch(function (error) {
        if (token !== searchToken) {
          return;
        }
        resultsEl.textContent = 'Search is unavailable: ' + error.message;
      });
  }

  var initialQuery = getQueryFromLocation();
  if (input) {
    input.value = initialQuery;
    var debounce = null;
    input.addEventListener('input', function () {
      if (debounce) {
        clearTimeout(debounce);
      }
      debounce = setTimeout(function () {
        runSearch(input.value);
      }, 120);
    });
  }
  if (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var value = input ? input.value : '';
      if (window.history && window.history.replaceState) {
        var url = new URL(window.location.href);
        url.searchParams.set('q', value);
        window.history.replaceState(null, '', url.toString());
      }
      runSearch(value);
    });
  }
  if (initialQuery) {
    runSearch(initialQuery);
  } else {
    resultsEl.textContent = '';
  }
})();
