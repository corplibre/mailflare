/** The source offer shown wherever people use the app (see src/app/source/route.ts). */
export function SourceLink({ className = "" }: { className?: string }) {
	return (
		<a href="/source" target="_blank" rel="noreferrer" className={`${className} text-xs text-fg-muted hover:underline`}>
			Source code (AGPL-3.0)
		</a>
	);
}
