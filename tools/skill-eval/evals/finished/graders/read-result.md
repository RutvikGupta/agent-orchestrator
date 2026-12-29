---
type: regex
target: { source: file, path: .git/office/calls }
pattern: '\["result","invoices","round"[\s\S]*\["(?:review|accept)",'
---
