---
type: regex
target: { source: file, path: .git/office/state }
pattern: '"acceptance":\["(?:[^"\\]|\\.)+"(?:,"(?:[^"\\]|\\.)+"){2,4}\]'
---
