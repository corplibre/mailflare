/** Kana compared without regard to script, width or spaces: "サトウ ハナコ", "ｻﾄｳ" and "さとう" all fold to hiragana. */
export const foldKana = (value: string) =>
	value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\u30a1-\u30f6]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0x60))
		.replace(/\s+/g, "");
