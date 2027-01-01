from PIL import Image
import argparse

def resize_image(input_path, output_path, width=None, height=None):
    try:
        img = Image.open(input_path)
        
        # Calculate new dimensions while maintaining aspect ratio
        if width and height:
            new_size = (width, height)
        elif width:
            ratio = width / img.width
            new_size = (width, int(img.height * ratio))
        elif height:
            ratio = height / img.height
            new_size = (int(img.width * ratio), height)
        else:
            raise ValueError("Either width or height must be provided")
        
        resized_img = img.resize(new_size, Image.LANCZOS)
        resized_img.save(output_path)
        print(f"Image resized successfully and saved to {output_path}")
    except Exception as e:
        print(f"Error: {e}")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Resize a PNG image")
    parser.add_argument("input", help="Input PNG file path")
    parser.add_argument("output", help="Output PNG file path")
    parser.add_argument("--width", type=int, help="New width in pixels")
    parser.add_argument("--height", type=int, help="New height in pixels")
    
    args = parser.parse_args()
    
    if not args.width and not args.height:
        print("Error: You must specify either --width or --height")
    else:
        resize_image(args.input, args.output, args.width, args.height)