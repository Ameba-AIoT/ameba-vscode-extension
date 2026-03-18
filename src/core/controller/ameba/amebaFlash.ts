import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import * as fs from "fs/promises"
import * as path from "path"
import * as vscode from "vscode"
import { HostProvider } from "@/hosts/host-provider"
import { ShowMessageType } from "@/shared/proto/host/window"
import { fileExistsAtPath } from "@/utils/fs"
import type { Controller } from "../index"
import { amebaTerminalCheck } from "./amebaTerminalCheck"

interface FlashRegionInfo {
	type: string
	startAddr: string
	endAddr: string
	lineNumber: number
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath)
		return true
	} catch {
		return false
	}
}

interface FlashLayoutParseResult {
	layout: FlashRegionInfo[]
	definitionLine: number
}

function parseFlashLayout(fileContent: string, filePath: string): FlashLayoutParseResult {
	const result: FlashLayoutParseResult = {
		layout: [],
		definitionLine: -1,
	}
	const lines = fileContent.split(/\r?\n/)
	const targetDefinitionRegex = /^\s*(const\s+)?FlashLayoutInfo_TypeDef\s+Flash_Layout\s*\[\s*\]/
	const layoutDefinitions: { lineNumber: number; lineIndex: number }[] = []
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]
		if (targetDefinitionRegex.test(line)) {
			layoutDefinitions.push({
				lineNumber: i + 1,
				lineIndex: i,
			})
		}
	}
	if (layoutDefinitions.length === 0) {
		throw new Error(`Could not find 'FlashLayoutInfo_TypeDef Flash_Layout' definition in ${filePath}`)
	}
	const targetDef = layoutDefinitions.length >= 2 ? layoutDefinitions[layoutDefinitions.length - 1] : layoutDefinitions[0]
	result.definitionLine = targetDef.lineNumber
	let inTargetLayout = false
	let braceCount = 0
	for (let i = targetDef.lineIndex; i < lines.length; i++) {
		const lineNumber = i + 1
		const line = lines[i]
		if (!inTargetLayout && targetDefinitionRegex.test(line)) {
			inTargetLayout = true
			if (line.includes("{")) {
				braceCount += (line.match(/{/g) || []).length
			}
			if (line.includes("}")) {
				braceCount -= (line.match(/}/g) || []).length
			}
			if (braceCount > 0) {
				continue
			}
		}
		if (inTargetLayout) {
			braceCount += (line.match(/{/g) || []).length
			braceCount -= (line.match(/}/g) || []).length

			//【變更點 1】: 使用一個更寬鬆的 Regex 來捕捉可能的條目內容
			// 這個 Regex 會捕捉花括號內由逗號分隔的三個部分，但暫不驗證內容
			const potentialEntryRegex = /\{\s*([^,]+?)\s*,\s*([^,]+?)\s*,\s*([^}]+?)\s*\}/g
			let match: RegExpExecArray | null

			// 在一行內循環查找所有可能的條目
			while ((match = potentialEntryRegex.exec(line)) !== null) {
				const rawType = match[1].trim()
				const rawStartAddr = match[2].trim()
				const rawEndAddr = match[3].trim()

				// 忽略表格的結束標記
				if (rawType === "0xFF") {
					continue
				}

				//【變更點 2】: 對捕捉到的地址字串進行嚴格的格式驗證
				// 這個 Regex 只允許 '0x' 開頭，後跟純十六進位字符
				const strictHexRegex = /^0x[0-9a-fA-F]+$/

				if (!strictHexRegex.test(rawStartAddr)) {
					throw new Error(
						`Invalid start address format in ${filePath} (line ${lineNumber}): "${rawStartAddr}". Address must be a valid hexadecimal number (e.g., 0x...).`,
					)
				}
				if (!strictHexRegex.test(rawEndAddr)) {
					throw new Error(
						`Invalid end address format in ${filePath} (line ${lineNumber}): "${rawEndAddr}". Address must be a valid hexadecimal number (e.g., 0x...).`,
					)
				}

				// 只有在所有驗證通過後，才將條目加入結果中
				result.layout.push({
					type: rawType,
					startAddr: rawStartAddr,
					endAddr: rawEndAddr,
					lineNumber: lineNumber,
				})
			}

			if (braceCount <= 0) {
				inTargetLayout = false
				break
			}
		}
	}
	if (result.layout.length === 0) {
		throw new Error(`No valid entries found in 'Flash_Layout' table (line ${result.definitionLine}) in ${filePath}`)
	}
	return result
}

function validateFlashLayout(layout: FlashRegionInfo[]): { isValid: boolean; error?: string } {
	const validRegions = layout.filter((region) => !(region.startAddr === "0xFFFFFFFF" && region.endAddr === "0xFFFFFFFF"))
	try {
		validRegions.sort((a, b) => parseInt(a.startAddr, 16) - parseInt(b.startAddr, 16))
	} catch (e) {
		return { isValid: false, error: "Failed to sort regions due to invalid hex address format." }
	}
	for (let i = 0; i < validRegions.length; i++) {
		const region = validRegions[i]
		const startNum = parseInt(region.startAddr, 16)
		const endNum = parseInt(region.endAddr, 16)
		if (isNaN(startNum) || isNaN(endNum)) {
			return { isValid: false, error: `Region ${region.type} (line ${region.lineNumber}) has a non-hexadecimal address.` }
		}
		if (startNum >= endNum) {
			return {
				isValid: false,
				error: `Validation failed for region ${region.type} (line ${region.lineNumber}): Start address (${region.startAddr}) must be less than end address (${region.endAddr}).`,
			}
		}
		if (!/^0x[0-9a-fA-F]+000$/.test(region.startAddr)) {
			return {
				isValid: false,
				error: `Validation failed for region ${region.type} (line ${region.lineNumber}): Start address (${region.startAddr}) is not 4K-aligned (must end in '000').`,
			}
		}
		if (!/^0x[0-9a-fA-F]+FFF$/.test(region.endAddr)) {
			return {
				isValid: false,
				error: `Validation failed for region ${region.type} (line ${region.lineNumber}): End address (${region.endAddr}) is not 4K-aligned (must end in 'FFF').`,
			}
		}
		if (i + 1 < validRegions.length) {
			const nextRegion = validRegions[i + 1]
			const nextStartNum = parseInt(nextRegion.startAddr, 16)
			if (endNum >= nextStartNum) {
				return {
					isValid: false,
					error: `Validation failed: Region ${region.type} (line ${region.lineNumber}) (${region.startAddr} - ${region.endAddr}) overlaps with region ${nextRegion.type} (line ${nextRegion.lineNumber}) (${nextRegion.startAddr}).`,
				}
			}
		}
	}
	return { isValid: true }
}

/**
 * 检查文件大小是否超过指定的地址范围容量
 *
 * @param {string} fullPath - 文件的完整路径
 * @param {string} startAddress - 起始地址 (例如: 0x08000000)
 * @param {string} endAddress - 结束地址 (例如: 0x0801FFFF)
 * @returns {boolean} - 如果文件大小超过范围返回 true，否则返回 false
 */
async function isFileOverLayout(fullPath: string, startAddress: string, endAddress: string): Promise<boolean> {
	try {
		const stat = await fs.stat(fullPath)
		const fileSize = stat.size

		const startAddressNum = parseInt(startAddress, 16)
		const endAddressNum = parseInt(endAddress, 16)

		const limitSize = endAddressNum - startAddressNum + 1

		console.log(`Checking file: ${fullPath}`)
		console.log(`File Size: ${fileSize} bytes`)
		console.log(`Address Range: 0x${startAddressNum.toString(16)} - 0x${endAddressNum.toString(16)}`)
		console.log(`Limit Size: ${limitSize} bytes`)

		if (fileSize > limitSize) {
			console.warn(`Warning: File size (${fileSize}) exceeds the limit (${limitSize})!`)
			return true
		}

		return false
	} catch (error) {
		console.error(`Error checking file size: ${error.message}`)
		return false
	}
}

async function openFlashCfgFileAtLayoutDefinition(filePath: string, definitionLine: number) {
	try {
		await HostProvider.window.showTextDocument({
			path: filePath,
			options: {
				preview: false,
				preserveFocus: false,
				startLine: definitionLine,
				startCharacter: 1,
			},
		})
		console.log(`Successfully opened ${filePath} at Flash_Layout definition (line ${definitionLine})`)
	} catch (error) {
		const errorMsg = error instanceof Error ? error.message : String(error)
		HostProvider.window.showMessage({
			type: ShowMessageType.ERROR,
			message: `Failed to open flash config file: ${errorMsg}`,
		})
	}
}

/**
 * Parses the root CMakeLists.txt to find the boot image name.
 * @param sdkRoot The root directory of the Ameba SDK.
 * @param icSelection The selected IC (e.g., "amebaL2").
 * @returns The boot image name (e.g., "amebaL2_boot.bin") or a default if not found.
 */
async function getBootImageName(sdkRoot: string, icSelection: string): Promise<string> {
	const projectDir = path.join(sdkRoot, `${icSelection}_gcc_project`)
	const socDir = path.join(sdkRoot, `component/soc/${icSelection}/project`)
	const cmakeFileDir = (await fileExistsAtPath(socDir)) ? socDir : projectDir
	const cmakeFilePath = path.join(cmakeFileDir, "CMakeLists.txt")
	const defaultBootImageName = "km4_boot_all.bin"

	try {
		const cmakeContent = await fs.readFile(cmakeFilePath, "utf-8")
		const bootNameRegex = /\bset\s*\(\s*boot_name\s+([\w._-]+)\s*\)/
		const match = cmakeContent.match(bootNameRegex)

		if (match && match[1]) {
			console.log(`Found boot_name in CMakeLists.txt: ${match[1]}`)
			return match[1]
		} else {
			console.log(`'boot_name' not found in ${cmakeFilePath}, using default: ${defaultBootImageName}`)
			return defaultBootImageName
		}
	} catch (error) {
		console.warn(
			`Could not read ${cmakeFilePath} to determine boot image name. Using default: ${defaultBootImageName}. Error: ${error}`,
		)
		return defaultBootImageName
	}
}

/**
 * @param sdkRoot
 * @param icSelection
 * @returns image_name
 */
async function getAppImageName(sdkRoot: string, flashBuildDir: string, icSelection: string): Promise<string> {
	const projectDir = path.join(sdkRoot, `${icSelection}_gcc_project`)
	const socDir = path.join(sdkRoot, `component/soc/${icSelection}/project`)
	const cmakeFileDir = (await fileExistsAtPath(socDir)) ? socDir : projectDir
	const cmakeFilePath = path.join(cmakeFileDir, "CMakeLists.txt")
	const configFilePath = path.join(flashBuildDir, "build", ".config")

	// 1. 读取.config文件
	let configContent = ""
	try {
		configContent = await fs.readFile(configFilePath, "utf-8")
	} catch (error) {
		console.log(`'.config' file not found at ${configFilePath}. Assuming all configs are disabled.`)
	}
	const isConfigSet = (name: string): boolean => configContent.includes(`${name}=y`)

	// 2. 读取 CMakeLists.txt
	let cmakeContent: string
	try {
		cmakeContent = await fs.readFile(cmakeFilePath, "utf-8")
	} catch (error) {
		throw new Error(`CMakeLists.txt not found at ${cmakeFilePath}. Cannot determine flash image name.`)
	}

	// 3. 解析
	let searchScope = cmakeContent

	// 正则表达式，查询Config配置
	const outerConditionRegex = /if\s*\(\s*(CONFIG_[\w_]+)\s*\)\s*([\s\S]*?)\s*else\s*\(\s*\)\s*([\s\S]*?)\s*endif\s*\(\s*\)/i
	const outerMatch = cmakeContent.match(outerConditionRegex)

	if (outerMatch) {
		const configVar = outerMatch[1]
		const ifBlock = outerMatch[2]
		const elseBlock = outerMatch[3]

		console.log(`Found outer conditional block based on: ${configVar}`)
		if (isConfigSet(configVar)) {
			console.log(`'${configVar}' is set. Searching for app_name in 'if' block.`)
			searchScope = ifBlock
		} else {
			console.log(`'${configVar}' is not set. Searching for app_name in 'else' block.`)
			searchScope = elseBlock
		}
	}

	// 在確定的範圍內查找 app_name 的定義
	// Regex: ameba_set_if( <CONFIG_VAR>  app_name  <name_if_true>  p_ELSE  <name_if_false> )
	const appNameRegex = /ameba_set_if\s*\(\s*(CONFIG_[\w_]+)\s+app_name\s+([\w._-]+)\s+p_ELSE\s+([\w._-]+)\s*\)/
	const appNameMatch = searchScope.match(appNameRegex)

	if (appNameMatch) {
		const innerConfigVar = appNameMatch[1]
		const nameIfTrue = appNameMatch[2]
		const nameIfFalse = appNameMatch[3]

		return isConfigSet(innerConfigVar) ? nameIfTrue : nameIfFalse
	}

	// 如果沒有找到 ameba_set_if，嘗試尋找 ameba_firmware_package 的第一個參數（不含變數）
	const firmwarePackageRegex = /ameba_firmware_package\s*\(\s*([\w._-]+)/
	const packageMatch = searchScope.match(firmwarePackageRegex)
	if (packageMatch) {
		return packageMatch[1]
	}

	throw new Error(
		`Could not parse app_name from ${cmakeFilePath}. Check 'ameba_set_if' or 'ameba_firmware_package' definitions.`,
	)
}

export async function amebaFlash(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	try {
		// 1. 检查配置
		const sdkRoot = await controller.getAmebaSdkRoot()
		const icSelection = await controller.getAmebaIcSelection()
		const socSelection = await controller.getAmebaSocSelection()
		const serialPort = await controller.getSelectedAmebaSerialPort()
		const includeVfs = vscode.workspace.getConfiguration("ameba").get<boolean>("flash.includeVfs") ?? false
		const resetBoard = vscode.workspace.getConfiguration("ameba").get<boolean>("flash.resetBoard") ?? true
		const memoryType = vscode.workspace.getConfiguration("ameba").get<string>("flash.memoryType") ?? "Nor"
		const baudRate = vscode.workspace.getConfiguration("ameba").get<number>("flash.baudRate") ?? 2000000
		const isNandFlash = memoryType === "Nand"

		if (!sdkRoot) {
			HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: "Ameba SDK root directory not configured." })
			return Empty.create({})
		}
		if (!icSelection || !socSelection) {
			HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: "Ameba IC not selected." })
			return Empty.create({})
		}
		if (!serialPort) {
			HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: "Serial Port not selected." })
			return Empty.create({})
		}

		const envValid = await controller.getAmebaEnvValid(sdkRoot)
		const flashProjectDir = path.join(sdkRoot, `${icSelection}_gcc_project`)
		const flashDir = envValid ? sdkRoot : flashProjectDir
		const flashBuildDir = envValid ? path.join(sdkRoot, `build_${socSelection}`) : flashProjectDir

		const isSafeToProceed = await amebaTerminalCheck(flashBuildDir)
		if (!isSafeToProceed) {
			return Empty.create({})
		}

		// 2. 解析 ameba_flashcfg.c
		const flashCfgPath = path.join(sdkRoot, "component", "soc", "usrcfg", icSelection, "ameba_flashcfg.c")
		let parseResult: FlashLayoutParseResult
		try {
			const fileContent = await fs.readFile(flashCfgPath, "utf-8")
			parseResult = parseFlashLayout(fileContent, flashCfgPath)
		} catch (parseError) {
			await openFlashCfgFileAtLayoutDefinition(flashCfgPath, 0)
			const userMessage = parseError instanceof Error ? parseError.message : String(parseError)
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: `Failed to process config file: ${userMessage}`,
			})
			return Empty.create({})
		}

		// 3. 检查Flash Layout
		const validationResult = validateFlashLayout(parseResult.layout)
		if (!validationResult.isValid) {
			await openFlashCfgFileAtLayoutDefinition(flashCfgPath, parseResult.definitionLine)
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: `Invalid flash layout in ${flashCfgPath}: ${validationResult.error}`,
			})
			return Empty.create({})
		}

		let bootImageName: string
		try {
			bootImageName = await getBootImageName(sdkRoot, icSelection)
			console.log(`Successfully parsed boot image name: ${bootImageName}`)
		} catch (error) {
			// getBootImageName is designed to not throw, but we catch just in case.
			const userMessage = error instanceof Error ? error.message : String(error)
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: `Failed to determine boot image name: ${userMessage}`,
			})
			return Empty.create({})
		}

		// 4. 获取app固件名
		let appImageName: string
		try {
			appImageName = await getAppImageName(sdkRoot, flashBuildDir, icSelection)
			console.log(`Successfully parsed app image name: ${appImageName}`)
		} catch (error) {
			const userMessage = error instanceof Error ? error.message : String(error)
			HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: userMessage })
			return Empty.create({})
		}

		// 6. 获取烧录的固件和offset
		const imageTypeToFileName = new Map<string, string>([
			["IMG_BOOT", bootImageName],
			["IMG_APP_OTA1", appImageName],
			["VFS1", "vfs.bin"],
		])

		const effectivePort = serialPort.isRemote ? path.basename(serialPort.path) : serialPort.path

		const commandParts: string[] = ["python"]

		if (envValid) {
			commandParts.push("ameba.py", "flash", `${socSelection}`)
		} else {
			commandParts.push("flash.py")
		}

		commandParts.push("--port", effectivePort)
		commandParts.push("--baudrate", baudRate.toString())
		commandParts.push("--memory-type", memoryType.toLowerCase())

		if (serialPort.isRemote) {
			const remoteHost = serialPort.host
			commandParts.push("--remote-server", remoteHost)
			if (serialPort.pw) {
				commandParts.push("--remote-password", serialPort.pw)
			}
		}

		for (const currentRegion of parseResult.layout) {
			if (currentRegion.type === "VFS1" && !includeVfs) {
				console.log("Skipping VFS1 flash because 'ameba.flash.includeVfs' setting is disabled.")
				continue // 跳過此區域，繼續處理下一個
			}

			const imageFileName = imageTypeToFileName.get(currentRegion.type)

			if (imageFileName) {
				const imagePath = path.join(flashBuildDir, imageFileName)
				if (await fileExists(imagePath)) {
					// 文件存在：计算endAddr并添加到烧录命令
					try {
						const endAddrNum = parseInt(currentRegion.endAddr, 16)
						const commandEndAddr = `0x${(endAddrNum + 1).toString(16).toUpperCase()}`
						if (await isFileOverLayout(imagePath, currentRegion.startAddr, currentRegion.endAddr)) {
							HostProvider.window.showMessage({
								type: ShowMessageType.ERROR,
								message: `File ${imagePath} is over Layout. Please check the Flash Layout: ${currentRegion.type}. Address Range: ${currentRegion.startAddr} - ${currentRegion.endAddr}`,
							})
							await openFlashCfgFileAtLayoutDefinition(flashCfgPath, parseResult.definitionLine)
							return Empty.create({})
						} else {
							if (isNandFlash) {
								const baseAddress = 0x08000000
								const startAddrNum = parseInt(currentRegion.startAddr, 16) - baseAddress
								const endAddrNum = parseInt(commandEndAddr, 16) - baseAddress

								const adjustedStartAddr = "0x" + startAddrNum.toString(16).toUpperCase()
								const adjustedEndAddr = "0x" + endAddrNum.toString(16).toUpperCase()
								commandParts.push("--image", imageFileName, adjustedStartAddr, adjustedEndAddr)
							} else {
								commandParts.push("--image", imageFileName, currentRegion.startAddr, commandEndAddr)
							}
							console.log(
								`Added ${currentRegion.type} firmware to flash command: ${imageFileName} (${currentRegion.startAddr} - ${commandEndAddr})`,
							)
						}
					} catch (e) {
						console.error(
							`Could not calculate end address for ${currentRegion.type} (line ${currentRegion.lineNumber}):`,
							e,
						)
						await openFlashCfgFileAtLayoutDefinition(flashCfgPath, parseResult.definitionLine)
					}
				} else {
					// 文件不存在：判断是否为VFS1
					if (currentRegion.type === "VFS1") {
						// VFS1未找到：仅日志提示，不阻断流程
						console.log(`VFS1 firmware not found at ${imagePath}, skipping VFS1 flash step.`)
					} else {
						// 其他核心固件未找到：报错并终止
						HostProvider.window.showMessage({
							type: ShowMessageType.ERROR,
							message: `Flash image not found: ${imagePath}. Please build the project first.`,
						})
						return Empty.create({})
					}
				}
			}
		}

		if (commandParts.length <= 4) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "No burnable image types (like IMG_BOOT, IMG_APP_OTA1) found in the Flash_Layout table.",
			})
			await openFlashCfgFileAtLayoutDefinition(flashCfgPath, parseResult.definitionLine)
			return Empty.create({})
		}

		if (!resetBoard) {
			commandParts.push("--no-reset")
		}

		// 6. 执行烧录命令
		const flashCommand = commandParts.join(" ")
		const terminalManager = controller.amebaTerminalManager
		const terminalInfo = await terminalManager.getOrCreateAmebaTerminal(sdkRoot, envValid)
		if (!terminalInfo) {
			HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: "Failed to create Ameba terminal." })
			return Empty.create({})
		}

		terminalInfo.terminal.show()
		terminalInfo.terminal.sendText(`cd "${flashDir}"`, true)
		console.log(`amebaflash to terminal path: ${flashDir}`)
		terminalInfo.terminal.sendText(flashCommand, true)
		console.log(`amebaflash to terminal cmd: ${flashCommand}`)

		return Empty.create({})
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		HostProvider.window.showMessage({
			type: ShowMessageType.ERROR,
			message: `An error occurred during the flashing process: ${errorMessage}`,
		})
		return Empty.create({})
	}
}
