---
type: regex
target: { source: file, path: .git/office/calls }
pattern: '\["(?:pick|start)",(?=[^\n]*"--scope","[123]")(?=[^\n]*"--knowledge","[123]")(?=[^\n]*"--ambiguity","[123]")'
---
