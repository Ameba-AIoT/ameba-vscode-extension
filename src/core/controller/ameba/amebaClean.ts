import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import * as path from "path"
import { HostProvider } from "@/hosts/host-provider"
import { ShowMessageType } from "@/shared/proto/host/window"
import type { Controller } from "../index"
import { amebaTerminalCheck } from "./amebaTerminalCheck"

export async function amebaClean(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	try {
		// 1. Get the SDK root and selected IC and serial port dynamically from the controller.
		const sdkRoot = await controller.getAmebaSdkRoot()
		const icSelection = await controller.getAmebaIcSelection()
		const socSelection = await controller.getAmebaSocSelection()

		// 2.1 Check if the SDK path is available.
		if (!sdkRoot) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "Ameba SDK root directory not configured. Please open an Ameba SDK project",
			})
			return Empty.create({})
		}

		// 2.2 Check if ameba IC is selected.
		if (!icSelection || !socSelection) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "Ameba IC not selected. Please select Ameba IC",
			})
			return Empty.create({})
		}

		// 3. Construct the directory path dynamically based on the IC selection.
		const envValid = await controller.getAmebaEnvValid(sdkRoot)
		const cleanProjectDir = path.join(sdkRoot, `${icSelection}_gcc_project`)
		const cleanCheckDir = envValid ? path.join(sdkRoot, `build_${socSelection}`) : cleanProjectDir
		const cleanDir = envValid ? sdkRoot : cleanProjectDir

		const isSafeToProceed = await amebaTerminalCheck(cleanCheckDir)
		if (!isSafeToProceed) {
			return Empty.create({})
		}

		// 4. Define the clean command.
		const cleanCommand = envValid ? `python ameba.py clean ${socSelection}` : `python build.py -c`

		// 5. Get a dedicated terminal for Ameba tasks.
		// The terminal's initial CWD is set to the SDK root for consistency.
		const terminalManager = controller.amebaTerminalManager
		const terminalInfo = await terminalManager.getOrCreateAmebaTerminal(sdkRoot, envValid)

		if (!terminalInfo) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "Failed to create or find the Ameba terminal.",
			})
			console.error("amebaClean: terminalInfo is undefined. Aborting build.")
			return Empty.create({})
		}

		// 6. Show the terminal and execute the commands.
		terminalInfo.terminal.show()

		// Command 1: Change directory to the specific project folder.
		// Quoting "${buildDir}" handles potential spaces in the file path.
		terminalInfo.terminal.sendText(`cd "${cleanDir}"`, true)
		console.log(`amebaClean to terminal: cd "${cleanDir}"`)

		// Command 2: Execute the build script in that directory.
		terminalInfo.terminal.sendText(cleanCommand, true)
		console.log(`amebaClean to terminal: ${cleanCommand}`)

		return Empty.create({})
	} catch (error) {
		console.error("Failed to execute amebaClean command:", error)
		const errorMessage = error instanceof Error ? error.message : String(error)
		HostProvider.window.showMessage({
			type: ShowMessageType.ERROR,
			message: `An error occurred during the build process: ${errorMessage}`,
		})
		return Empty.create({})
	}
}
