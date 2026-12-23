-- IDE smoke test: Neovim's built-in LSP client driving `bolt --lsp`.
-- Run by ide-smoke.mjs: nvim --headless --clean -l editors/nvim-smoke.lua <bolt> <dir>
-- Uses only client APIs available since Neovim 0.9 (Ubuntu 24.04 ships 0.9.5).
local bolt, dir = arg[1], arg[2]
local failures = 0
local function check(cond, what)
  if cond then io.stdout:write('ok   ' .. what .. '\n')
  else failures = failures + 1; io.stdout:write('FAIL ' .. what .. '\n') end
end

vim.cmd('edit ' .. vim.fn.fnameescape(dir .. '/src/main.ts'))
local buf = vim.api.nvim_get_current_buf()
local id = vim.lsp.start({name = 'bolt', cmd = {bolt, '--lsp'}, root_dir = dir})
check(id ~= nil, 'client started')
local client = vim.lsp.get_client_by_id(id)
check(vim.wait(5000, function() return client.initialized end), 'initialized')

-- Diagnostics: main.ts calls helper() from util.ts with the wrong arity (needs bolt.project).
check(vim.wait(5000, function() return #vim.diagnostic.get(buf) > 0 end), 'diagnostics arrive')
local d = vim.diagnostic.get(buf)[1] or {}
check(d.message == 'wrong argument count', 'message: ' .. tostring(d.message))
check(d.lnum == 2 and d.col == 11, ('position %s:%s'):format(d.lnum, d.col))

-- Fix it in the buffer; diagnostics clear without saving.
vim.api.nvim_buf_set_lines(buf, 2, 3, false, {'    return helper(x)+1;'})
check(vim.wait(5000, function() return #vim.diagnostic.get(buf) == 0 end), 'diagnostics clear after edit')

-- Formatting rewrites the buffer to the canonical style.
vim.lsp.buf.format({bufnr = buf, async = false, timeout_ms = 5000})
local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), '\n')
local expected = table.concat(vim.fn.readfile(dir .. '/expected.ts'), '\n')
check(text == expected, 'format result matches bolt --fmt')

local function at(line, character)
  return {textDocument = {uri = vim.uri_from_bufnr(buf)}, position = {line = line, character = character}}
end
local function request(method, params)
  local responses = vim.lsp.buf_request_sync(buf, method, params, 5000) or {}
  for _, response in pairs(responses) do return response.result end
end

-- Hover and go to definition across files (util.ts is not open).
local hover = request('textDocument/hover', at(2, 12))
check(hover and hover.contents.value:find('function helper%(v: i32%): i32') ~= nil, 'hover shows signature')
local def = request('textDocument/definition', at(2, 12))
check(def and vim.uri_to_fname(def.uri):match('util%.ts$') ~= nil and def.range.start.line == 0, 'definition in util.ts')

local symbols = request('textDocument/documentSymbol', {textDocument = {uri = vim.uri_from_bufnr(buf)}}) or {}
check(#symbols == 1 and symbols[1].name == 'run', 'document symbols')

client:stop()
vim.wait(2000, function() return client:is_stopped() end)
io.stdout:write(failures == 0 and 'PASS\n' or ('FAILED ' .. failures .. '\n'))
vim.cmd(failures == 0 and 'qall!' or 'cquit!')
