import { EmptyRequest, StringRequest } from "@shared/proto/cline/common"
//import open from "open"
import * as vscode from "vscode"
import { HostProvider } from "@/hosts/host-provider"

/**
 * Writes text to the system clipboard
 * @param text The text to write to the clipboard
 * @returns Promise that resolves when the operation is complete
 * @throws Error if the operation fails
 */
export async function writeTextToClipboard(text: string): Promise<void> {
	try {
		await HostProvider.env.clipboardWriteText(StringRequest.create({ value: text }))
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		throw new Error(`Failed to write to clipboard: ${errorMessage}`)
	}
}

/**
 * Reads text from the system clipboard
 * @returns Promise that resolves to the clipboard text
 * @throws Error if the operation fails
 */
export async function readTextFromClipboard(): Promise<string> {
	try {
		const response = await HostProvider.env.clipboardReadText(EmptyRequest.create({}))
		return response.value
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		throw new Error(`Failed to read from clipboard: ${errorMessage}`)
	}
}

/**
 * Opens an external URL in the default browser
 * @param url The URL to open
 * @returns Promise that resolves when the operation is complete
 * @throws Error if the operation fails
 */
/* realtek ameba add start*/
export async function openExternal(url: string): Promise<void> {
	console.log("Requesting to open external URL:", url)
	try {
		// 1. 將字串 URL 解析為 vscode.Uri 物件
		const uri = vscode.Uri.parse(url)
		// 2. 呼叫官方 API，這會將請求傳回本機 VS Code 視窗處理
		await HostProvider.env.openExternal(StringRequest.create({ value: url }))
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		throw new Error(`Failed to open external URL: ${errorMessage}`)
	}
}
/* realtek ameba add end*/
