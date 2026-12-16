-- Rex supports Kitty graphics. Use the Ghostty fallback until Snacks detects Rex.
if vim.env.TERM_PROGRAM == "rex" then
  vim.env.SNACKS_GHOSTTY = vim.env.SNACKS_GHOSTTY or "1"
end

return {
  {
    "folke/snacks.nvim",
    -- ImageMagick converts non-PNG images.
    opts = { image = {} },
  },
}
