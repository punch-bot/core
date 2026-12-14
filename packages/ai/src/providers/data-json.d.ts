declare module "*/data/.manifest.json" {
	const value: { generatedAt: string };
	export default value;
}

declare module "*.json" {
	const value: never;
	export default value;
}
