function icat --description "Show images in the terminal via the kitty graphics protocol"
    if test (count $argv) -eq 0
        echo "usage: icat IMAGE..." >&2
        return 1
    end
    set -l result 0
    for f in $argv
        if not test -f $f
            echo "icat: $f: no such file" >&2
            set result 1
            continue
        end
        # Kitty limits chunks to 4096 bytes. Buffer one chunk to mark the last with m=0.
        magick $f'[0]' -auto-orient -resize '1200x1200>' png:- 2>/dev/null | base64 | tr -d '\n' | fold -w 4096 | awk '
            NR > 1 { printf "\033_G%sm=1;%s\033\134", (NR == 2 ? "a=T,f=100,q=2," : ""), prev }
            { prev = $0 }
            END { if (NR) printf "\033_G%sm=0;%s\033\134\n", (NR == 1 ? "a=T,f=100,q=2," : ""), prev }'
        if test $pipestatus[1] -ne 0
            echo "icat: $f: not an image ImageMagick can read" >&2
            set result 1
        end
    end
    return $result
end
