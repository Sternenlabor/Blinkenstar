// Host probe for the font: runs the firmware's glyph lookup (fontGlyph() in lib/Display/font.h) for every
// possible text byte and prints what the display would get.
//
// Usage: FontHost
//
// Output: one JSON object on stdout, {"count": <glyphs>, "glyphs": [[<column>, ...], ...]} with 256 entries.
#include <stdint.h>
#include <stdio.h>

#include "../lib/Display/font.h"

/**
 * Print the columns of all 256 text bytes as the firmware finds them.
 *
 * @returns Process exit status.
 */
int main()
{
    printf("{\"count\": %d, \"glyphs\": [", FONT_GLYPH_COUNT);
    for (int code = 0; code < 256; ++code)
    {
        const uint8_t *glyph = fontGlyph(static_cast<uint8_t>(code));
        const uint8_t width = pgm_read_byte(glyph);

        printf("%s[", code == 0 ? "" : ", ");
        for (uint8_t column = 1; column <= width; ++column)
        {
            printf("%s%d", column == 1 ? "" : ", ", pgm_read_byte(glyph + column));
        }
        printf("]");
    }
    printf("]}\n");
    return 0;
}
