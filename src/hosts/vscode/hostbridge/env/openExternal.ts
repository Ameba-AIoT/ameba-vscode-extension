import { Empty, StringRequest } from "@shared/proto/cline/common"
import * as vscode from "vscode"

export async function openExternal(request: StringRequest): Promise<Empty> {
	const url = request.value

	if (url) {
		try {
			// 1. 將字串 URL 解析為 vscode.Uri 物件
			const uri = vscode.Uri.parse(url)
			// 2. 呼叫 VS Code 官方 API 在本機打開瀏覽器
			await vscode.env.openExternal(uri)
		} catch (error) {
			// 為了更好的除錯，在控制台印出詳細錯誤
			console.error(`Failed to open external URL: ${url}`, error)
			// 也可以考慮拋出一個錯誤，讓呼叫方知道操作失敗
			// throw new Error(`Could not open external link: ${url}`);
		}
	} else {
		console.warn("openExternal called with an empty URL.")
	}

	// 3. 無論成功與否（除非拋出錯誤），都返回一個 Empty 物件，表示請求已處理
	return Empty.create({})
}
