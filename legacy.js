// Older versions opened PDFs at viewer.html; send those links to the reader.
location.replace('read.html' + location.search + location.hash);
